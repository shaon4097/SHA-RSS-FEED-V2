import { appError, type AppError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { dbRow, dbRun, prepareStatement, type Db } from "../db/sql.js";

export const DEFAULT_RELEVANCE_THRESHOLD = 0.30;

export interface ThresholdMetrics {
  readonly threshold: number;
  readonly precision: number;
  readonly recall: number;
  readonly f1: number;
  readonly falsePositiveRate: number;
  readonly falseNegativeRate: number;
}

export async function getRelevanceThreshold(db: Db): Promise<Result<number, AppError>> {
  const row = await dbRow(db, "load relevance threshold", `
    SELECT value FROM ranking_settings WHERE key = 'relevance_threshold'`,
  [], { value: "number" });
  if (!row.ok) return row;
  if (!row.value || !Number.isFinite(row.value.value) || row.value.value < 0 || row.value.value > 1) {
    return ok(DEFAULT_RELEVANCE_THRESHOLD);
  }
  return ok(row.value.value);
}

export async function getMedicalFilterThreshold(db: Db): Promise<Result<number, AppError>> {
  const row = await dbRow(db, "load medical filter threshold", `
    SELECT value FROM ranking_settings WHERE key = 'medical_filter_threshold'`,
  [], { value: "number" });
  if (!row.ok) return row;
  if (!row.value || !Number.isFinite(row.value.value) || row.value.value < 0 || row.value.value > 1) {
    return ok(DEFAULT_RELEVANCE_THRESHOLD);
  }
  return ok(row.value.value);
}

export async function setMedicalFilterThreshold(
  db: Db,
  threshold: number,
  now = new Date().toISOString(),
): Promise<Result<number, AppError>> {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    return err(appError("CONFIG_ERROR", "Medical filter threshold must be between 0 and 1."));
  }
  const result = await dbRun("update medical filter threshold", () => {
    prepareStatement(db, `
      INSERT INTO ranking_settings (key, value, version, updated_at)
      VALUES ('medical_filter_threshold', ?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        version = ranking_settings.version + 1,
        updated_at = excluded.updated_at
    `).run(threshold, now);
  });
  return result.ok ? ok(threshold) : result;
}

export async function setRelevanceThreshold(
  db: Db,
  threshold: number,
  now = new Date().toISOString(),
): Promise<Result<number, AppError>> {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    return err(appError("CONFIG_ERROR", "Relevance threshold must be between 0 and 1."));
  }
  const result = await dbRun("update relevance threshold", () => {
    prepareStatement(db, `
      INSERT INTO ranking_settings (key, value, version, updated_at)
      VALUES ('relevance_threshold', ?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        version = ranking_settings.version + 1,
        updated_at = excluded.updated_at
    `).run(threshold, now);
  });
  return result.ok ? ok(threshold) : result;
}

export function evaluateThreshold(
  samples: readonly { readonly score: number; readonly expected: boolean }[],
  threshold: number,
): ThresholdMetrics {
  let truePositive = 0;
  let trueNegative = 0;
  let falsePositive = 0;
  let falseNegative = 0;
  for (const sample of samples) {
    const predicted = sample.score >= threshold;
    if (predicted && sample.expected) truePositive++;
    if (!predicted && !sample.expected) trueNegative++;
    if (predicted && !sample.expected) falsePositive++;
    if (!predicted && sample.expected) falseNegative++;
  }
  const predictedPositive = truePositive + falsePositive;
  const actualPositive = truePositive + falseNegative;
  const negativeCount = trueNegative + falsePositive;
  const precision = predictedPositive === 0 ? 0 : truePositive / predictedPositive;
  const recall = actualPositive === 0 ? 0 : truePositive / actualPositive;
  const f1 = precision + recall === 0 ? 0 : 2 * precision * recall / (precision + recall);
  return {
    threshold,
    precision,
    recall,
    f1,
    falsePositiveRate: negativeCount === 0 ? 0 : falsePositive / negativeCount,
    falseNegativeRate: actualPositive === 0 ? 0 : falseNegative / actualPositive,
  };
}

export function tuneRelevanceThreshold(
  samples: readonly { readonly score: number; readonly expected: boolean }[],
  options: { readonly maxFalsePositiveRate?: number; readonly maxFalseNegativeRate?: number } = {},
): ThresholdMetrics {
  const candidates = [...new Set([
    0,
    1,
    ...samples.map((sample) => sample.score),
  ])]
    .map((threshold) => evaluateThreshold(samples, threshold))
    .filter((metrics) =>
      metrics.falsePositiveRate <= (options.maxFalsePositiveRate ?? 1)
      && metrics.falseNegativeRate <= (options.maxFalseNegativeRate ?? 1))
    .sort((left, right) =>
      right.f1 - left.f1
      || right.precision - left.precision
      || right.recall - left.recall
      || left.threshold - right.threshold);
  return candidates[0] ?? evaluateThreshold(samples, DEFAULT_RELEVANCE_THRESHOLD);
}
