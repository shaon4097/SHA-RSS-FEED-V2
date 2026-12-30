import type { RankedArticleResponse } from "../api/types.js";
import { type AppError } from "../core/errors.js";
import { ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { listRankableArticles } from "../db/articleRepo.js";
import type { Db } from "../db/sql.js";
import { normalizeMedicalText } from "./phraseMatcher.js";
import { loadMedicalTermIndex } from "./medicalTermIndex.js";
import {
  calculateNoveltyScore,
  calculatePageRankHits,
  calculateRelevanceScore,
  calculateSourceQuality,
  calculateTimeRelevancy,
  calculateUserPreference,
  collectArticleTerms,
} from "./rankingCriteria.js";
import { getRelevanceThreshold } from "./relevanceThreshold.js";
import { getRankingWeights } from "./rankingWeights.js";

/**
 * Filter eligible articles, calculate the configured criteria, combine them, and sort.
 */
export async function rankMedicalArticles(
  db: Db,
  interests: readonly string[],
  now = Date.now(),
  region: string | null = null,
): Promise<Result<RankedArticleResponse[], AppError>> {
  const weightResult = await getRankingWeights(db);
  if (!weightResult.ok) return weightResult;
  const weights = weightResult.value;
  const medicalTermsResult = await loadMedicalTermIndex(db);
  if (!medicalTermsResult.ok) return medicalTermsResult;
  const medicalTerms = medicalTermsResult.value;

  const rankable = await listRankableArticles(db, region);
  if (!rankable.ok) return rankable;
  const sourceArticles = rankable.value;
  const sourceTerms = new Map(
    sourceArticles.map((article) => [article.id, collectArticleTerms(article, medicalTerms)]),
  );
  const relevanceById = new Map(
    sourceArticles.map((article) => [
      article.id,
      calculateRelevanceScore(sourceTerms.get(article.id) ?? new Set(), medicalTerms),
    ]),
  );

  const thresholdResult = await getRelevanceThreshold(db);
  if (!thresholdResult.ok) return thresholdResult;
  const articles = sourceArticles.filter(
    (article) => (relevanceById.get(article.id) ?? 0) >= thresholdResult.value,
  );
  if (articles.length === 0) return ok([]);

  const pageRankById = calculatePageRankHits(articles);
  const interestTerms = new Set(interests.map(normalizeMedicalText).filter(Boolean));
  const termsById = new Map(articles.map((article) => [
    article.id,
    sourceTerms.get(article.id) ?? new Set<string>(),
  ]));

  const scored = articles.map((article) => {
    const terms = termsById.get(article.id) ?? new Set<string>();
    const relevancy = relevanceById.get(article.id) ?? 0;
    const novelty = calculateNoveltyScore(article, terms, articles, termsById);
    const timeRelevancy = calculateTimeRelevancy(article.publishedAt, now);
    const pageRank = pageRankById.get(article.id) ?? 0;
    const sourceQuality = calculateSourceQuality(article.sourceType);
    const userPreference = calculateUserPreference(terms, interestTerms);
    const scoreBreakdown = {
      relevancy,
      novelty,
      timeRelevancy,
      pageRank,
      systemPreference: sourceQuality,
      userPreference,
    };
    const weightedAverage = (
      (relevancy * weights.relevancy)
      + (timeRelevancy * weights.timeRelevancy)
      + (sourceQuality * weights.systemPreference)
      + (novelty * weights.novelty)
      + (pageRank * weights.pageRank)
      + (userPreference * weights.userPreference)
    );
    return { article, weightedAverage, scoreBreakdown };
  });

  const minScore = scored.reduce((min, item) => Math.min(min, item.weightedAverage), Infinity);
  const maxScore = scored.reduce((max, item) => Math.max(max, item.weightedAverage), -Infinity);
  const { normalizedScoreMin, normalizedScoreMax } = settings.ranking;
  const rankedArticles = scored.map(({ article, weightedAverage, scoreBreakdown }) => {
    const normalized = maxScore === minScore ? 1 : (weightedAverage - minScore) / (maxScore - minScore);
    const score = normalizedScoreMin + normalized * (normalizedScoreMax - normalizedScoreMin);
    const { publishedAt: _publishedAt, sourceType: _sourceType, ...response } = article;
    return { ...response, score, scoreBreakdown };
  }).sort((left, right) => right.score - left.score || (Date.parse(right.date) || 0) - (Date.parse(left.date) || 0));

  return ok(rankedArticles);
}
