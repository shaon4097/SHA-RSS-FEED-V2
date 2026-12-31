import { settings } from "../config/settings.js";
import type { RankableArticle } from "../db/articleRepo.js";
import { MedicalPhraseMatcher, normalizeMedicalText, type PhraseOccurrence } from "./phraseMatcher.js";
import { medicalTermOccurrences, type MedicalTermIndex } from "./medicalTermIndex.js";
import { calculateNonMedicalPenalty } from "./nonMedicalSignals.js";

export type MedicalField = "title" | "summary" | "body" | "metadata";

export interface TermFrequencies {
  readonly title: number;
  readonly summary: number;
  readonly body: number;
  readonly metadata: number;
}

export interface TermPositions {
  readonly title: readonly (PhraseOccurrence & { readonly alias: string })[];
  readonly summary: readonly (PhraseOccurrence & { readonly alias: string })[];
  readonly body: readonly (PhraseOccurrence & { readonly alias: string })[];
  readonly metadata: readonly (PhraseOccurrence & { readonly alias: string })[];
}

export interface MedicalTermPosting {
  readonly frequencies: TermFrequencies;
  readonly positions: TermPositions;
}

export interface ArticleAnnotation {
  readonly terms: ReadonlySet<string>;
  readonly frequenciesByTerm: ReadonlyMap<string, TermFrequencies>;
  readonly positionsByTerm: ReadonlyMap<string, TermPositions>;
  readonly fieldLengths: Readonly<Record<MedicalField, number>>;
  readonly contextScore: number;
  readonly evidenceScore: number;
  readonly nonMedicalPenalty: number;
}

export interface MedicalArticleIndex {
  readonly annotationsByArticleId: ReadonlyMap<number, ArticleAnnotation>;
  readonly postingsByTerm: ReadonlyMap<string, ReadonlyMap<number, MedicalTermPosting>>;
  /** Whole-corpus document frequency for each term. Use this for BM25, not the candidate postings size. */
  readonly documentFrequencyByTerm: ReadonlyMap<string, number>;
  readonly averageFieldLengths: Readonly<Record<MedicalField, number>>;
  readonly documentCount: number;
}

export const MEDICAL_FIELDS: readonly MedicalField[] = ["title", "summary", "body", "metadata"];
const CONTEXT_MATCHERS = settings.ranking.contextSignalGroups.map(
  ([, terms]) => new MedicalPhraseMatcher(terms),
);
const EVIDENCE_MATCHERS = settings.ranking.evidenceSignalGroups.map(
  ([, terms]) => new MedicalPhraseMatcher(terms),
);

function normalizedLength(text: string): number {
  const normalized = normalizeMedicalText(text);
  return normalized ? normalized.split(" ").length : 0;
}

function allArticleText(article: RankableArticle): string {
  return [
    article.title,
    article.summary,
    article.body,
    ...article.tags,
    ...article.metaTags,
    ...article.keywords,
  ].join(" ");
}

function scoreSignalGroups(text: string, matchers: readonly MedicalPhraseMatcher[]): number {
  if (matchers.length === 0) return 0;
  const matchedGroups = matchers.filter((matcher) => matcher.matches(text).size > 0).length;
  return matchedGroups / matchers.length;
}

export interface ArticleSignals {
  readonly contextScore: number;
  readonly evidenceScore: number;
  readonly nonMedicalPenalty: number;
}

/** Score the non-vocabulary text signals of an article; they do not depend on the stored term index. */
export function scoreArticleSignals(article: RankableArticle): ArticleSignals {
  const text = allArticleText(article);
  return {
    contextScore: scoreSignalGroups(text, CONTEXT_MATCHERS),
    evidenceScore: scoreSignalGroups(text, EVIDENCE_MATCHERS),
    nonMedicalPenalty: calculateNonMedicalPenalty(article),
  };
}

/** Annotate medical concepts by field while retaining non-medical metadata terms for personalization. */
export function annotateArticle(article: RankableArticle, medicalTerms: MedicalTermIndex): ArticleAnnotation {
  const metadata = [...article.tags, ...article.metaTags, ...article.keywords].join(" ");
  const fieldText: Readonly<Record<MedicalField, string>> = {
    title: article.title,
    summary: article.summary,
    body: article.body,
    metadata,
  };
  const frequenciesByField = new Map<MedicalField, Map<string, number>>();
  const positionsByField = new Map<MedicalField, Map<string, Array<PhraseOccurrence & { readonly alias: string }>>>();
  const terms = new Set(
    [...article.tags, ...article.metaTags, ...article.keywords]
      .map(normalizeMedicalText)
      .filter(Boolean),
  );
  const fieldLengths: Record<MedicalField, number> = {
    title: normalizedLength(article.title),
    summary: normalizedLength(article.summary),
    body: normalizedLength(article.body),
    metadata: normalizedLength(metadata),
  };

  for (const field of MEDICAL_FIELDS) {
    const frequencies = new Map<string, number>();
    const positions = new Map<string, Array<PhraseOccurrence & { readonly alias: string }>>();
    for (const occurrence of medicalTermOccurrences(fieldText[field], medicalTerms)) {
      frequencies.set(occurrence.canonicalTerm, (frequencies.get(occurrence.canonicalTerm) ?? 0) + 1);
      const termPositions = positions.get(occurrence.canonicalTerm) ?? [];
      termPositions.push({ start: occurrence.start, end: occurrence.end, alias: occurrence.alias });
      positions.set(occurrence.canonicalTerm, termPositions);
    }
    frequenciesByField.set(field, frequencies);
    positionsByField.set(field, positions);
    for (const term of frequencies.keys()) terms.add(term);
  }

  const frequenciesByTerm = new Map<string, TermFrequencies>();
  const positionsByTerm = new Map<string, TermPositions>();
  const uniqueTerms = new Set(MEDICAL_FIELDS.flatMap((field) => [...(frequenciesByField.get(field)?.keys() ?? [])]));
  for (const term of uniqueTerms) {
    frequenciesByTerm.set(term, {
      title: frequenciesByField.get("title")?.get(term) ?? 0,
      summary: frequenciesByField.get("summary")?.get(term) ?? 0,
      body: frequenciesByField.get("body")?.get(term) ?? 0,
      metadata: frequenciesByField.get("metadata")?.get(term) ?? 0,
    });
    positionsByTerm.set(term, {
      title: positionsByField.get("title")?.get(term) ?? [],
      summary: positionsByField.get("summary")?.get(term) ?? [],
      body: positionsByField.get("body")?.get(term) ?? [],
      metadata: positionsByField.get("metadata")?.get(term) ?? [],
    });
  }

  return {
    terms,
    frequenciesByTerm,
    positionsByTerm,
    fieldLengths,
    ...scoreArticleSignals(article),
  };
}

/** Build an in-memory index over the given articles (used by tests and small candidate sets). */
export function buildMedicalArticleIndex(
  articles: readonly RankableArticle[],
  medicalTerms: MedicalTermIndex,
): MedicalArticleIndex {
  const annotationsByArticleId = new Map<number, ArticleAnnotation>();
  const postingsByTerm = new Map<string, Map<number, MedicalTermPosting>>();
  const documentFrequencyByTerm = new Map<string, number>();
  const fieldLengthTotals: Record<MedicalField, number> = { title: 0, summary: 0, body: 0, metadata: 0 };

  for (const article of articles) {
    const annotation = annotateArticle(article, medicalTerms);
    annotationsByArticleId.set(article.id, annotation);
    for (const field of MEDICAL_FIELDS) fieldLengthTotals[field] += annotation.fieldLengths[field];
    for (const [term, frequencies] of annotation.frequenciesByTerm) {
      let postings = postingsByTerm.get(term);
      if (!postings) {
        postings = new Map();
        postingsByTerm.set(term, postings);
      }
      postings.set(article.id, {
        frequencies,
        positions: annotation.positionsByTerm.get(term) ?? {
          title: [],
          summary: [],
          body: [],
          metadata: [],
        },
      });
      documentFrequencyByTerm.set(term, (documentFrequencyByTerm.get(term) ?? 0) + 1);
    }
  }

  const documentCount = articles.length;
  const averageFieldLengths: Record<MedicalField, number> = {
    title: documentCount === 0 ? 0 : fieldLengthTotals.title / documentCount,
    summary: documentCount === 0 ? 0 : fieldLengthTotals.summary / documentCount,
    body: documentCount === 0 ? 0 : fieldLengthTotals.body / documentCount,
    metadata: documentCount === 0 ? 0 : fieldLengthTotals.metadata / documentCount,
  };

  return { annotationsByArticleId, postingsByTerm, documentFrequencyByTerm, averageFieldLengths, documentCount };
}

function bm25TermFrequency(
  termFrequency: number,
  documentLength: number,
  averageLength: number,
  k1: number,
  b: number,
): number {
  if (termFrequency === 0 || averageLength === 0) return 0;
  const normalization = k1 * (1 - b + b * documentLength / averageLength);
  return termFrequency * (k1 + 1) / (termFrequency + normalization);
}

/** Fielded BM25 using title, summary, body, and curated metadata frequencies. */
export function calculateBm25Score(
  articleId: number,
  index: MedicalArticleIndex,
  medicalTerms: MedicalTermIndex,
): number {
  const annotation = index.annotationsByArticleId.get(articleId);
  if (!annotation || index.documentCount === 0) return 0;
  const { k1, b, titleBoost, summaryBoost, bodyBoost, metadataBoost, saturation } = settings.ranking.bm25;
  const fieldBoosts: Readonly<Record<MedicalField, number>> = {
    title: titleBoost,
    summary: summaryBoost,
    body: bodyBoost,
    metadata: metadataBoost,
  };
  let rawScore = 0;
  let maxTermWeight = 0;

  for (const [term, frequencies] of annotation.frequenciesByTerm) {
    const documentFrequency = index.documentFrequencyByTerm.get(term) ?? 0;
    const termWeight = medicalTerms.weightByTerm.get(term) ?? 0;
    if (documentFrequency === 0 || termWeight === 0) continue;
    maxTermWeight = Math.max(maxTermWeight, termWeight);
    // Keep common medical concepts useful without removing the inverse-frequency preference for rare terms.
    const inverseDocumentFrequency = 1
      + Math.log((index.documentCount + 0.5) / (documentFrequency + 0.5));
    for (const field of MEDICAL_FIELDS) {
      rawScore += termWeight * inverseDocumentFrequency * fieldBoosts[field]
        * bm25TermFrequency(
          frequencies[field],
          annotation.fieldLengths[field],
          index.averageFieldLengths[field],
          k1,
          b,
        );
    }
  }

  if (rawScore <= 0) return 0;
  // The vocabulary weight remains an upper bound after BM25 saturation.
  return Math.min(rawScore / (rawScore + saturation), maxTermWeight);
}

/** Blend normalized BM25 and supporting signals; the penalty can only lower the result. */
export function calculateRelevanceScore(
  bm25: number,
  context: number,
  evidence: number,
  penalty: number,
): number {
  const blend = settings.ranking.relevanceBlend;
  const combined = bm25 * blend.bm25 + context * blend.context + evidence * blend.evidence;
  return Math.max(0, Math.min(1, combined * (1 - penalty)));
}

/** Calculate normalized PageRank from unique article-title mentions in RSS bodies. */
export function calculatePageRankHits(articles: readonly RankableArticle[]): Map<number, number> {
  const count = articles.length;
  if (count === 0) return new Map();

  const titles = articles.map((article) => normalizeMedicalText(article.title));
  const titleCounts = new Map<string, number>();
  for (const title of titles) {
    if (title) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }

  const targetIndexByTitle = new Map<string, number>();
  for (const [index, title] of titles.entries()) {
    if (title && titleCounts.get(title) === 1) targetIndexByTitle.set(title, index);
  }
  const titleMatcher = new MedicalPhraseMatcher(targetIndexByTitle.keys());
  const outgoing = articles.map((source) => {
    const targets: number[] = [];
    for (const title of titleMatcher.matches(source.body)) {
      const targetIndex = targetIndexByTitle.get(title);
      const target = targetIndex === undefined ? undefined : articles[targetIndex];
      if (targetIndex !== undefined && target && source.id !== target.id) targets.push(targetIndex);
    }
    return targets.sort((left, right) => left - right);
  });

  const { damping, tolerance, maxIterations } = settings.ranking.pageRank;
  let ranks = Array<number>(count).fill(1 / count);
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    const danglingRank = ranks.reduce(
      (sum, rank, index) => sum + ((outgoing[index]?.length ?? 0) === 0 ? rank : 0),
      0,
    );
    const baseRank = (1 - damping) / count + damping * danglingRank / count;
    const nextRanks = Array<number>(count).fill(baseRank);
    outgoing.forEach((targets, sourceIndex) => {
      if (targets.length === 0) return;
      const contribution = damping * (ranks[sourceIndex] ?? 0) / targets.length;
      for (const targetIndex of targets) nextRanks[targetIndex] = (nextRanks[targetIndex] ?? 0) + contribution;
    });

    const maxChange = nextRanks.reduce(
      (max, rank, index) => Math.max(max, Math.abs(rank - (ranks[index] ?? 0))),
      0,
    );
    ranks = nextRanks;
    if (maxChange < tolerance) break;
  }

  const maxRank = ranks.reduce((max, rank) => Math.max(max, rank), 0);
  return new Map(articles.map((article, index) => [
    article.id,
    maxRank === 0 ? 0 : (ranks[index] ?? 0) / maxRank,
  ]));
}

/** Novelty is one minus the greatest Jaccard similarity to an older article. */
export function calculateNoveltyScore(
  article: RankableArticle,
  terms: ReadonlySet<string>,
  articles: readonly RankableArticle[],
  termsById: ReadonlyMap<number, ReadonlySet<string>>,
): number {
  let maxSimilarity = 0;
  for (const previous of articles) {
    if (previous.publishedAt >= article.publishedAt) continue;
    const previousTerms = termsById.get(previous.id);
    if (previousTerms) maxSimilarity = Math.max(maxSimilarity, jaccardSimilarity(terms, previousTerms));
  }
  return 1 - maxSimilarity;
}

/** Recency decays exponentially using the configured time constant. */
export function calculateTimeRelevancy(publishedAt: number, now: number): number {
  const timeDecayMs = settings.ranking.timeDecayHours * 60 * 60 * 1000;
  const ageMs = Math.max(0, now - publishedAt);
  return Math.exp(-ageMs / timeDecayMs);
}

/** Map feed metadata into the configured source-quality preference score. */
export function calculateSourceQuality(sourceType: string | null): number {
  const kind = normalizeMedicalText(sourceType ?? "");
  const preference = settings.ranking.systemPreference;
  if (kind === "core journal" || kind === "journal") return preference.coreJournal;
  if (kind === "institution") return preference.institution;
  if (kind === "news") return preference.news;
  if (kind === "blog") return preference.blog;
  return preference.other;
}

/** Matching an interest scores 1; no match is a neutral 0.5, not a rejection. */
export function calculateUserPreference(terms: ReadonlySet<string>, interests: ReadonlySet<string>): number {
  const matched = [...interests].some((interest) =>
    [...terms].some((term) => term === interest || term.includes(interest) || interest.includes(term))
  );
  return matched ? 1 : 0.5;
}

function jaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 && right.size === 0) return 1;
  let intersection = 0;
  for (const term of left) if (right.has(term)) intersection++;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}
