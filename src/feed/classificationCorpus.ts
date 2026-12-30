import { appError, type AppError } from "../core/errors.js";
import { capture } from "../core/capture.js";
import { err, ok, type Result } from "../core/result.js";
import { isStringArray } from "../core/guards.js";
import { dbRows, dbRun, prepareStatement, type Db } from "../db/sql.js";
import type { ArticleResponse } from "../api/types.js";
import { loadMedicalTermIndex, type MedicalTermIndex } from "./medicalTermIndex.js";
import { scoreMedicalArticle } from "./medicalFilter.js";
import {
  evaluateThreshold,
  getMedicalFilterThreshold,
  setMedicalFilterThreshold,
  tuneRelevanceThreshold,
} from "./relevanceThreshold.js";

export interface ClassificationSample {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly metaTags: readonly string[];
  readonly keywords: readonly string[];
  readonly expectedMedical: boolean;
  readonly predictedMedical?: boolean;
  readonly score?: number;
  readonly articleId?: number;
  readonly split: string;
  readonly difficulty: string;
  readonly rationale: string;
  readonly labelSource: string;
}

export interface ClassificationMetrics {
  readonly total: number;
  readonly truePositive: number;
  readonly trueNegative: number;
  readonly falsePositive: number;
  readonly falseNegative: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly accuracy: number;
}

const SAMPLE_ROW = {
  id: "string",
  title: "string",
  summary: "string",
  tags: "string",
  meta_tags: "string",
  keywords: "string",
  expected_medical: "number",
  predicted_medical: "number?",
  score: "number?",
  article_id: "number?",
  split: "string",
  difficulty: "string",
  rationale: "string",
  label_source: "string",
} as const;

export async function saveClassificationSample(
  db: Db,
  sample: ClassificationSample,
  now = new Date().toISOString(),
): Promise<Result<void, AppError>> {
  if (!sample.id.trim() || !sample.title.trim() || !sample.labelSource.trim()
    || !isStringArray(sample.tags) || !isStringArray(sample.metaTags) || !isStringArray(sample.keywords)
    || (sample.score !== undefined && (!Number.isFinite(sample.score) || sample.score < 0 || sample.score > 1))
    || (sample.articleId !== undefined && (!Number.isSafeInteger(sample.articleId) || sample.articleId <= 0))) {
    return err(appError("BAD_REQUEST", "Classification sample has invalid required fields."));
  }
  return dbRun("save classification sample", () => {
    prepareStatement(db, `
      INSERT INTO medical_filter_samples
        (id, title, summary, tags, meta_tags, keywords, expected_medical, predicted_medical, score, article_id, split, difficulty, rationale, label_source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, summary = excluded.summary, tags = excluded.tags,
        meta_tags = excluded.meta_tags, keywords = excluded.keywords,
        expected_medical = excluded.expected_medical, predicted_medical = excluded.predicted_medical,
        score = excluded.score,
        article_id = excluded.article_id, split = excluded.split,
        difficulty = excluded.difficulty, rationale = excluded.rationale,
        label_source = excluded.label_source, updated_at = excluded.updated_at
    `).run(
      sample.id, sample.title, sample.summary, JSON.stringify(sample.tags), JSON.stringify(sample.metaTags),
      JSON.stringify(sample.keywords), sample.expectedMedical ? 1 : 0,
      sample.predictedMedical === undefined ? null : Number(sample.predictedMedical),
      sample.score ?? null, sample.articleId ?? null, sample.split, sample.difficulty,
      sample.rationale, sample.labelSource, now, now,
    );
  });
}

export async function listClassificationSamples(
  db: Db,
  split = "evaluation",
): Promise<Result<ClassificationSample[], AppError>> {
  const rows = await dbRows(db, "list classification samples", `
    SELECT id, title, summary, tags, meta_tags, keywords, expected_medical, predicted_medical, score, article_id,
      split, difficulty, rationale, label_source
    FROM medical_filter_samples WHERE split = ? ORDER BY id`,
  [split], SAMPLE_ROW);
  if (!rows.ok) return rows;
  const decoded: ClassificationSample[] = [];
  for (const row of rows.value) {
    const parsedTags = await capture("DB_ERROR", `Invalid tags in classification sample ${row.id}`, (): unknown => JSON.parse(row.tags));
    const parsedMetaTags = await capture("DB_ERROR", `Invalid metadata tags in classification sample ${row.id}`, (): unknown => JSON.parse(row.meta_tags));
    const parsedKeywords = await capture("DB_ERROR", `Invalid keywords in classification sample ${row.id}`, (): unknown => JSON.parse(row.keywords));
    if (!parsedTags.ok) return parsedTags;
    if (!parsedMetaTags.ok) return parsedMetaTags;
    if (!parsedKeywords.ok) return parsedKeywords;
    if (!isStringArray(parsedTags.value) || !isStringArray(parsedMetaTags.value) || !isStringArray(parsedKeywords.value)) {
      return err(appError("DB_ERROR", `Invalid term arrays in classification sample ${row.id}.`));
    }
    decoded.push({
      id: row.id,
      title: row.title,
      summary: row.summary,
      tags: parsedTags.value,
      metaTags: parsedMetaTags.value,
      keywords: parsedKeywords.value,
      expectedMedical: row.expected_medical === 1,
      ...(row.predicted_medical === null ? {} : { predictedMedical: row.predicted_medical === 1 }),
      ...(row.score === null ? {} : { score: row.score }),
      ...(row.article_id === null ? {} : { articleId: row.article_id }),
      split: row.split,
      difficulty: row.difficulty,
      rationale: row.rationale,
      labelSource: row.label_source,
    } satisfies ClassificationSample);
  }
  return ok(decoded);
}

export function evaluateClassificationSamples(
  samples: readonly ClassificationSample[],
  index: MedicalTermIndex,
  threshold = 0.3,
): ClassificationMetrics {
  return evaluateClassificationSamplesAtThreshold(samples, threshold, index);
}

export function evaluateClassificationSamplesAtThreshold(
  samples: readonly ClassificationSample[],
  threshold: number,
  index: MedicalTermIndex,
): ClassificationMetrics {
  let truePositive = 0;
  let trueNegative = 0;
  let falsePositive = 0;
  let falseNegative = 0;
  for (const sample of samples) {
    const article: Pick<ArticleResponse, "title" | "summary" | "tags" | "metaTags" | "keywords"> = {
      title: sample.title,
      summary: sample.summary,
      tags: [...sample.tags],
      metaTags: [...sample.metaTags],
      keywords: [...sample.keywords],
    };
    const predicted = scoreMedicalArticle(article, index) >= threshold;
    if (predicted && sample.expectedMedical) truePositive++;
    else if (!predicted && !sample.expectedMedical) trueNegative++;
    else if (predicted) falsePositive++;
    else falseNegative++;
  }
  const positives = truePositive + falseNegative;
  const predictedPositives = truePositive + falsePositive;
  const precision = predictedPositives === 0 ? 0 : truePositive / predictedPositives;
  const recall = positives === 0 ? 0 : truePositive / positives;
  return {
    total: samples.length,
    truePositive,
    trueNegative,
    falsePositive,
    falseNegative,
    precision,
    recall,
    f1: precision + recall === 0 ? 0 : 2 * precision * recall / (precision + recall),
    accuracy: samples.length === 0 ? 0 : (truePositive + trueNegative) / samples.length,
  };
}

export interface FeedbackThresholdResult {
  readonly updated: boolean;
  readonly current: number;
  readonly candidate: number;
  readonly currentF1: number;
  readonly candidateF1: number;
  readonly validationSamples: number;
  readonly reason: string;
}

function isValidationSample(id: string): boolean {
  let hash = 0;
  for (const character of id) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0;
  return hash % 5 === 0;
}

export async function tuneMedicalFilterThresholdFromFeedback(
  db: Db,
  options: { readonly minimumSamples?: number; readonly maximumFalsePositiveRate?: number } = {},
): Promise<Result<FeedbackThresholdResult, AppError>> {
  const all = await listClassificationSamples(db, "feedback");
  if (!all.ok) return all;
  const labeled = all.value.filter((sample) => sample.score !== undefined);
  const training = labeled.filter((sample) => !isValidationSample(sample.id));
  const validation = labeled.filter((sample) => isValidationSample(sample.id));
  const minimumSamples = options.minimumSamples ?? 40;
  const currentResult = await getMedicalFilterThreshold(db);
  if (!currentResult.ok) return currentResult;
  const current = currentResult.value;
  const asScores = (samples: readonly ClassificationSample[]) =>
    samples.map((sample) => ({ score: sample.score ?? 0, expected: sample.expectedMedical }));
  const currentMetrics = evaluateThreshold(asScores(validation), current);
  const blocked = (reason: string): Result<FeedbackThresholdResult, AppError> => ok({
    updated: false,
    current,
    candidate: current,
    currentF1: currentMetrics.f1,
    candidateF1: currentMetrics.f1,
    validationSamples: validation.length,
    reason,
  });
  if (labeled.length < minimumSamples || training.length < 10 || validation.length < 10) {
    return blocked(`Need at least ${minimumSamples} verified feedback samples and 10 in each split.`);
  }
  if (!training.some((sample) => sample.expectedMedical) || !training.some((sample) => !sample.expectedMedical)
    || !validation.some((sample) => sample.expectedMedical) || !validation.some((sample) => !sample.expectedMedical)) {
    return blocked("Both medical and non-medical examples are required in training and validation.");
  }
  const tuned = tuneRelevanceThreshold(asScores(training), {
    maxFalsePositiveRate: options.maximumFalsePositiveRate ?? 0.2,
  });
  const candidateMetrics = evaluateThreshold(asScores(validation), tuned.threshold);
  if (candidateMetrics.falsePositiveRate > (options.maximumFalsePositiveRate ?? 0.2)
    || candidateMetrics.f1 <= currentMetrics.f1) {
    return ok({
      updated: false,
      current,
      candidate: tuned.threshold,
      currentF1: currentMetrics.f1,
      candidateF1: candidateMetrics.f1,
      validationSamples: validation.length,
      reason: "Candidate failed the held-out validation quality gate.",
    });
  }
  const updated = await setMedicalFilterThreshold(db, tuned.threshold);
  return updated.ok
    ? ok({
      updated: true,
      current,
      candidate: tuned.threshold,
      currentF1: currentMetrics.f1,
      candidateF1: candidateMetrics.f1,
      validationSamples: validation.length,
      reason: "Candidate improved held-out F1 and met the false-positive ceiling.",
    })
    : updated;
}

export async function evaluateStoredClassificationSamples(
  db: Db,
  split = "evaluation",
): Promise<Result<ClassificationMetrics, AppError>> {
  const samples = await listClassificationSamples(db, split);
  if (!samples.ok) return samples;
  const index = await loadMedicalTermIndex(db);
  if (!index.ok) return index;
  const threshold = await getMedicalFilterThreshold(db);
  return threshold.ok
    ? ok(evaluateClassificationSamples(samples.value, index.value, threshold.value))
    : threshold;
}
