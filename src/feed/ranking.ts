import type { RankedArticleResponse } from "../api/types.js";
import { type AppError } from "../core/errors.js";
import { ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { listRankableArticles } from "../db/articleRepo.js";
import { loadCorpusMedicalIndex } from "../db/articleTermIndexRepo.js";
import type { Db } from "../db/sql.js";
import { normalizeMedicalText } from "./phraseMatcher.js";
import { loadMedicalTermIndex } from "./medicalTermIndex.js";
import { classifyMedicalNews } from "./medicalNewsClassifier.js";
import {
  calculateBm25Score,
  calculateNoveltyScore,
  calculatePageRankHits,
  calculateRelevanceScore,
  calculateSourceQuality,
  calculateTimeRelevancy,
  calculateUserPreference,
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
  const medicalArticleIndex = await loadCorpusMedicalIndex(db, sourceArticles, medicalTerms);
  if (!medicalArticleIndex.ok) return medicalArticleIndex;
  const thresholdResult = await getRelevanceThreshold(db);
  if (!thresholdResult.ok) return thresholdResult;
  const featuresById = new Map(sourceArticles.map((article) => {
    const annotation = medicalArticleIndex.value.annotationsByArticleId.get(article.id);
    if (!annotation) return [article.id, {
      terms: new Set<string>(),
      relevancy: 0,
      bm25: 0,
      context: 0,
      evidence: 0,
      nonMedicalPenalty: 0,
      classification: classifyMedicalNews(article, {
        bm25: 0,
        context: 0,
        evidence: 0,
        candidateStrength: 0,
        terms: new Set<string>(),
      }, medicalTerms),
    }] as const;
    const bm25 = calculateBm25Score(article.id, medicalArticleIndex.value, medicalTerms);
    const relevancy = bm25 === 0
      ? 0
      : calculateRelevanceScore(bm25, annotation.contextScore, annotation.evidenceScore, annotation.nonMedicalPenalty);
    const classification = classifyMedicalNews(article, {
      bm25,
      context: annotation.contextScore,
      evidence: annotation.evidenceScore,
      candidateStrength: thresholdResult.value === 0
        ? Number(relevancy > 0)
        : Math.min(1, relevancy / thresholdResult.value),
      terms: annotation.terms,
    }, medicalTerms);
    return [article.id, {
      terms: annotation.terms,
      relevancy,
      bm25,
      context: annotation.contextScore,
      evidence: annotation.evidenceScore,
      nonMedicalPenalty: annotation.nonMedicalPenalty,
      classification,
    }] as const;
  }));
  const relevanceById = new Map(
    [...featuresById].map(([articleId, features]) => [articleId, features.relevancy]),
  );

  const articles = sourceArticles.filter(
    (article) => (relevanceById.get(article.id) ?? 0) >= thresholdResult.value
      && featuresById.get(article.id)?.classification.decision !== "reject",
  );
  if (articles.length === 0) return ok([]);

  const pageRankById = calculatePageRankHits(articles);
  const interestTerms = new Set(interests.map(normalizeMedicalText).filter(Boolean));
  const termsById = new Map(articles.map((article) => [
    article.id,
    featuresById.get(article.id)?.terms ?? new Set<string>(),
  ]));

  const scored = articles.map((article) => {
    const features = featuresById.get(article.id);
    const terms = termsById.get(article.id) ?? new Set<string>();
    const relevancy = features?.relevancy ?? 0;
    const novelty = calculateNoveltyScore(article, terms, articles, termsById);
    const timeRelevancy = calculateTimeRelevancy(article.publishedAt, now);
    const pageRank = pageRankById.get(article.id) ?? 0;
    const sourceQuality = calculateSourceQuality(article.sourceType);
    const userPreference = calculateUserPreference(terms, interestTerms);
    const scoreBreakdown = {
      relevancy,
      clinicalBm25: features?.bm25 ?? 0,
      context: features?.context ?? 0,
      evidence: features?.evidence ?? 0,
      nonMedicalPenalty: features?.nonMedicalPenalty ?? 0,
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
    const classification = featuresById.get(article.id)?.classification
      ?? classifyMedicalNews(article, {
        bm25: 0,
        context: 0,
        evidence: 0,
        candidateStrength: 0,
        terms: new Set<string>(),
      }, medicalTerms);
    return { ...response, score, scoreBreakdown, classification };
  }).sort((left, right) => right.score - left.score || (Date.parse(right.date) || 0) - (Date.parse(left.date) || 0));

  return ok(rankedArticles);
}
