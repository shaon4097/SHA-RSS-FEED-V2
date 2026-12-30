import { settings } from "../config/settings.js";
import type { RankableArticle } from "../db/articleRepo.js";
import { MedicalPhraseMatcher, normalizeMedicalText } from "./phraseMatcher.js";
import { medicalTermMatches, type MedicalTermIndex } from "./medicalTermIndex.js";

/** Collect the unique metadata and medical phrases used by relevance and novelty. */
export function collectArticleTerms(article: RankableArticle, medicalTerms: MedicalTermIndex): Set<string> {
  const terms = new Set(
    [...article.tags, ...article.metaTags, ...article.keywords]
      .map(normalizeMedicalText)
      .filter(Boolean),
  );
  const text = [article.title, article.summary, article.body].map(normalizeMedicalText).filter(Boolean).join(" ");
  for (const matched of medicalTermMatches(text, medicalTerms)) terms.add(matched);
  return terms;
}

/** Calculate normalized PageRank from unique article-title mentions in RSS bodies. */
export function calculatePageRankHits(articles: RankableArticle[]): Map<number, number> {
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

/** Relevance is the weighted share of an article's unique terms found in the medical vocabulary. */
export function calculateRelevanceScore(terms: ReadonlySet<string>, medicalTerms: MedicalTermIndex): number {
  if (terms.size === 0) return 0;
  let weightedMedicalCount = 0;
  for (const term of terms) {
    weightedMedicalCount += medicalTerms.weightByTerm.get(normalizeMedicalText(term)) ?? 0;
  }
  return Math.min(1, weightedMedicalCount / terms.size);
}

/** Novelty is one minus the greatest Jaccard similarity to an older article. */
export function calculateNoveltyScore(
  article: RankableArticle,
  terms: ReadonlySet<string>,
  articles: RankableArticle[],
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
