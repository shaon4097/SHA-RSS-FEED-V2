import { appError, type AppError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { dbRows, prepareStatement, transaction, type Db } from "../db/sql.js";

export interface RankingWeights {
  readonly relevancy: number;
  readonly novelty: number;
  readonly timeRelevancy: number;
  readonly pageRank: number;
  readonly systemPreference: number;
  readonly userPreference: number;
}

export const DEFAULT_RANKING_WEIGHTS: RankingWeights = {
  relevancy: 0.80,
  novelty: 0.04,
  timeRelevancy: 0.05,
  pageRank: 0.04,
  systemPreference: 0.05,
  userPreference: 0.02,
};

export function validateRankingWeights(weights: RankingWeights): Result<number, AppError> {
  const values: readonly number[] = [
    weights.relevancy,
    weights.novelty,
    weights.timeRelevancy,
    weights.pageRank,
    weights.systemPreference,
    weights.userPreference,
  ];
  if (values.some((weight) => !Number.isFinite(weight) || weight < 0)) {
    return err(appError("CONFIG_ERROR", "Ranking weights must be finite, non-negative numbers."));
  }
  const total = values.reduce((sum, weight) => sum + weight, 0);
  if (Math.abs(total - 1) > 1e-9) {
    return err(appError("CONFIG_ERROR", `Ranking weights must sum to 1.00; received ${total}.`));
  }
  return ok(total);
}

export async function getRankingWeights(db: Db): Promise<Result<RankingWeights, AppError>> {
  const rows = await dbRows(db, "load ranking weights",
    "SELECT factor, weight FROM ranking_weights", [],
    { factor: "string", weight: "number" });
  if (!rows.ok) return rows;
  const weights = { ...DEFAULT_RANKING_WEIGHTS };
  for (const row of rows.value) {
    if (row.factor === "relevancy") weights.relevancy = row.weight;
    if (row.factor === "novelty") weights.novelty = row.weight;
    if (row.factor === "timeRelevancy") weights.timeRelevancy = row.weight;
    if (row.factor === "pageRank") weights.pageRank = row.weight;
    if (row.factor === "systemPreference") weights.systemPreference = row.weight;
    if (row.factor === "userPreference") weights.userPreference = row.weight;
  }
  const valid = validateRankingWeights(weights);
  return valid.ok ? ok(weights) : valid;
}

export async function setRankingWeights(
  db: Db,
  weights: RankingWeights,
  now = new Date().toISOString(),
): Promise<Result<void, AppError>> {
  const valid = validateRankingWeights(weights);
  if (!valid.ok) return valid;
  const entries: readonly (readonly [keyof RankingWeights, number])[] = [
    ["relevancy", weights.relevancy],
    ["novelty", weights.novelty],
    ["timeRelevancy", weights.timeRelevancy],
    ["pageRank", weights.pageRank],
    ["systemPreference", weights.systemPreference],
    ["userPreference", weights.userPreference],
  ];
  return transaction(db, "update ranking weights", () => {
    for (const [factor, weight] of entries) {
      prepareStatement(db, `
          INSERT INTO ranking_weights (factor, weight, version, updated_at)
          VALUES (?, ?, 1, ?)
          ON CONFLICT(factor) DO UPDATE SET
            weight = excluded.weight,
            version = ranking_weights.version + 1,
            updated_at = excluded.updated_at
        `).run(factor, weight, now);
    }
  });
}
