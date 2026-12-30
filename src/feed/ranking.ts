import type { RankedArticleResponse } from "../api/types.js";
import { appError, type AppError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { listRankableArticles, type RankableArticle } from "../db/articleRepo.js";
import { dbRows, type Db } from "../db/sql.js";
import { MedicalPhraseMatcher, normalizeMedicalText } from "./phraseMatcher.js";
import { getRelevanceThreshold } from "./relevanceThreshold.js";
import { getRankingWeights } from "./rankingWeights.js";

// Make a tag or interest lowercase and remove extra spaces.
const normalize = normalizeMedicalText;
const normalizeText = normalizeMedicalText;

interface MedicalTermIndex {
  readonly matcher: MedicalPhraseMatcher;
  readonly weightByTerm: ReadonlyMap<string, number>;
}

// Read the medical vocabulary on every ranking request so edits take effect immediately.
async function loadMedicalTerms(db: Db): Promise<Result<MedicalTermIndex, AppError>> {
  const rows = await dbRows(db, "load medical terminology", `
    SELECT normalized_term AS term, weight
    FROM medical_terms
    WHERE normalized_term != ''
    ORDER BY term`,
  [], { term: "string", weight: "number" });
  if (!rows.ok) return rows;
  if (rows.value.some((row) => !Number.isFinite(row.weight) || row.weight < 0 || row.weight > 1)) {
    return err(appError("CONFIG_ERROR", "Medical term weights must be finite numbers from 0 to 1."));
  }
  const weightByTerm = new Map<string, number>();
  for (const row of rows.value) {
    const term = normalize(row.term);
    if (!term) continue;
    const current = weightByTerm.get(term);
    if (current === undefined || row.weight > current) weightByTerm.set(term, row.weight);
  }
  return ok({
    matcher: new MedicalPhraseMatcher(rows.value.map((row) => row.term)),
    weightByTerm,
  });
}

// Give each article a PageRank score based on other article titles mentioned in its RSS text.
// A title mention creates a link from the mentioning article to the mentioned article.
function calculatePageRankHits(
  articles: RankableArticle[],
): Map<number, number> {
  const count = articles.length;
  if (count === 0) return new Map();

  // Ignore a title if more than one article has that title.
  const titles = articles.map((article) => normalizeText(article.title));
  const titleCounts = new Map<string, number>();
  for (const title of titles) {
    if (title) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }

  const targetIndexByTitle = new Map<string, number>();
  for (const [index, title] of titles.entries()) {
    if (title && titleCounts.get(title) === 1) targetIndexByTitle.set(title, index);
  }
  const titleMatcher = new MedicalPhraseMatcher(targetIndexByTitle.keys());

  // RSS text is used here because actual article links are not stored.
  // outgoing[i] lists the articles mentioned by article i.
  const outgoing = articles.map((source) => {
    const targets: number[] = [];
    for (const title of titleMatcher.matches(source.body)) {
      const targetIndex = targetIndexByTitle.get(title);
      const target = targetIndex === undefined ? undefined : articles[targetIndex];
      if (targetIndex !== undefined && target && source.id !== target.id) {
        targets.push(targetIndex);
      }
    }
    return targets.sort((left, right) => left - right);
  });

  const { damping, tolerance, maxIterations } = settings.ranking.pageRank;
  // Give every article the same starting score: 1 divided by the article count.
  let ranks = Array<number>(count).fill(1 / count);

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    // Share the score of articles with no outgoing links evenly across all articles.
    const danglingRank = ranks.reduce(
      (sum, rank, index) => sum + ((outgoing[index]?.length ?? 0) === 0 ? rank : 0),
      0,
    );
    // Formula base: (1 - damping) / articleCount + damping * danglingScore / articleCount.
    const baseRank = (1 - damping) / count + damping * danglingRank / count;
    const nextRanks = Array<number>(count).fill(baseRank);

    // Each article shares its score equally among the articles it mentions.
    outgoing.forEach((targets, sourceIndex) => {
      if (targets.length === 0) return;
      const contribution = damping * (ranks[sourceIndex] ?? 0) / targets.length;
      for (const targetIndex of targets) nextRanks[targetIndex] = (nextRanks[targetIndex] ?? 0) + contribution;
    });

    // Stop when every score changes by less than the configured tolerance.
    const maxChange = nextRanks.reduce(
      (max, rank, index) => Math.max(max, Math.abs(rank - (ranks[index] ?? 0))),
      0,
    );
    ranks = nextRanks;
    if (maxChange < tolerance) break;
  }

  // Divide by the largest score so the strongest article gets 1 and the rest are 0 to 1.
  const maxRank = ranks.reduce((max, rank) => Math.max(max, rank), 0);
  return new Map(articles.map((article, index) => [
    article.id,
    maxRank === 0 ? 0 : (ranks[index] ?? 0) / maxRank,
  ]));
}

// Choose the source score from the feed's sourceType setting.
function systemPreference(sourceType: string | null): number {
  const kind = normalizeText(sourceType ?? "");
  if (kind === "core journal" || kind === "journal") {
    return settings.ranking.systemPreference.coreJournal;
  }
  if (kind === "news") return settings.ranking.systemPreference.news;
  return settings.ranking.systemPreference.other;
}

// Collect unique tags and keywords to describe an article's topic.
function articleTerms(article: RankableArticle, medicalTerms: MedicalTermIndex): Set<string> {
  const terms = new Set(
    [...article.tags, ...article.metaTags, ...article.keywords]
      .map(normalize)
      .filter(Boolean),
  );
  const text = [article.title, article.summary, article.body].map(normalizeText).filter(Boolean).join(" ");
  for (const matched of medicalTerms.matcher.matches(text)) terms.add(matched);
  return terms;
}

// Compare two articles by dividing their shared terms by all their unique terms.
function jaccardSimilarity(left: Set<string>, right: Set<string>): number {
  // Two articles with no terms are treated as fully similar.
  if (left.size === 0 && right.size === 0) return 1;
  let intersection = 0;
  for (const term of left) if (right.has(term)) intersection++;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// Give an article a higher novelty score when it differs from older articles.
function noveltyScore(
  article: RankableArticle,
  terms: Set<string>,
  articles: RankableArticle[],
  termsById: Map<number, Set<string>>,
): number {
  let maxSimilarity = 0;
  for (const previous of articles) {
    // Compare only with articles published before this one.
    if (previous.publishedAt >= article.publishedAt) continue;
    const previousTerms = termsById.get(previous.id);
    if (previousTerms) {
      maxSimilarity = Math.max(maxSimilarity, jaccardSimilarity(terms, previousTerms));
    }
  }
  return 1 - maxSimilarity;
}

// Relevancy is the share of an article's terms that are in the medical word list.
function relevanceScore(terms: Set<string>, medicalTerms: MedicalTermIndex): number {
  if (terms.size === 0) return 0;
  let weightedMedicalCount = 0;
  for (const term of terms) {
    const normalizedTerm = normalize(term);
    if (medicalTerms.matcher.matches(term).has(normalizedTerm)) {
      weightedMedicalCount += medicalTerms.weightByTerm.get(normalizedTerm) ?? 0;
    }
  }
  return Math.min(1, weightedMedicalCount / terms.size);
}

/**
 * Calculate each ranking factor, combine the weighted scores, and sort articles.
 */
export async function rankMedicalArticles(
  db: Db,
  interests: readonly string[],
  now = Date.now(),
  region: string | null = null,
): Promise<Result<RankedArticleResponse[], AppError>> {
  // Return an error if the configured weights are invalid.
  const weightResult = await getRankingWeights(db);
  if (!weightResult.ok) return weightResult;
  const weights = weightResult.value;
  const totalWeight = 1;

  // Return a useful error if the editable medical vocabulary is missing or invalid.
  const medicalTermsResult = await loadMedicalTerms(db);
  if (!medicalTermsResult.ok) return medicalTermsResult;
  const medicalTerms = medicalTermsResult.value;

  // Get recent articles from the allowed feed categories and selected region.
  const rankable = await listRankableArticles(db, region);
  if (!rankable.ok) return rankable;
  const sourceArticles = rankable.value;
  const sourceTerms = new Map(sourceArticles.map((article) => [article.id, articleTerms(article, medicalTerms)]));
  const relevanceById = new Map(
    sourceArticles.map((article) => [
      article.id,
      relevanceScore(sourceTerms.get(article.id) ?? new Set(), medicalTerms),
    ]),
  );
  // Remove articles whose medical relevancy is below the configured minimum.
  const thresholdResult = await getRelevanceThreshold(db);
  if (!thresholdResult.ok) return thresholdResult;
  const relevanceThreshold = thresholdResult.value;
  const articles = sourceArticles.filter(
    (article) => (relevanceById.get(article.id) ?? 0) >= relevanceThreshold,
  );
  if (articles.length === 0) return ok([]);

  // Calculate PageRank using only articles that passed the relevancy check.
  const pageRankById = calculatePageRankHits(articles);
  const interestTerms = [...new Set(interests.map(normalize).filter(Boolean))];
  const exactInterests = new Set(interestTerms);
  const termsById = new Map(articles.map((article) => [
    article.id,
    sourceTerms.get(article.id) ?? new Set<string>(),
  ]));
  const timeDecayMs = settings.ranking.timeDecayHours * 60 * 60 * 1000;

  const scored = articles.map((article) => {
    const terms = termsById.get(article.id) ?? new Set<string>();
    const relevancy = relevanceById.get(article.id) ?? 0;
    const novelty = noveltyScore(article, terms, articles, termsById);
    // Time = exp(-ageHours / 24). A future date is treated as age zero.
    const ageMs = Math.max(0, now - article.publishedAt);
    const timeRelevancy = Math.exp(-ageMs / timeDecayMs);
    const pageRank = pageRankById.get(article.id) ?? 0;
    // A matching interest scores 1. An article without a match scores 0.5.
    const articleHasInterest = [...exactInterests].some((interest) =>
      [...terms].some((term) => term === interest || term.includes(interest) || interest.includes(term))
    );
    const userPreference = articleHasInterest ? 1 : 0.5;
    const sourcePreference = systemPreference(article.sourceType);
    // Keep each factor in the response so its contribution can be inspected.
    const scoreBreakdown = {
      relevancy,
      novelty,
      timeRelevancy,
      pageRank,
      systemPreference: sourcePreference,
      userPreference,
    };
    // Total = each factor multiplied by its weight, then added together.
    // The weights add up to 1, so this total is also the weighted average.
    const weightedAverage = (
      (relevancy * weights.relevancy)
      + (timeRelevancy * weights.timeRelevancy)
      + (sourcePreference * weights.systemPreference)
      + (novelty * weights.novelty)
      + (pageRank * weights.pageRank)
      + (userPreference * weights.userPreference)
    ) / totalWeight;
    return { article, weightedAverage, scoreBreakdown };
  });

  // Min-max normalization: (score - minimum) / (maximum - minimum).
  // If all scores are equal, set normalized score to 1.
  const minScore = scored.reduce((min, item) => Math.min(min, item.weightedAverage), Infinity);
  const maxScore = scored.reduce((max, item) => Math.max(max, item.weightedAverage), -Infinity);
  const { normalizedScoreMin, normalizedScoreMax } = settings.ranking;

  const rankedArticles = scored.map(({ article, weightedAverage, scoreBreakdown }) => {
    const normalized = maxScore === minScore ? 1 : (weightedAverage - minScore) / (maxScore - minScore);
    const score = normalizedScoreMin + normalized * (normalizedScoreMax - normalizedScoreMin);
    // Do not include internal ranking fields in the API article data.
    const { publishedAt: _publishedAt, sourceType: _sourceType, ...response } = article;
    return { ...response, score, scoreBreakdown };
  // Sort by final score. If scores match, show the newer article first.
  }).sort((a, b) => b.score - a.score || (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));

  return ok(rankedArticles);
}
