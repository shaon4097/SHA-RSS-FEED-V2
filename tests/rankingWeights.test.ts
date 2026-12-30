import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { must } from "./must.js";
import { initSchema } from "../src/db/database.js";
import {
  DEFAULT_RANKING_WEIGHTS,
  getRankingWeights,
  setRankingWeights,
  validateRankingWeights,
} from "../src/feed/rankingWeights.js";

test("ranking weights load from SQLite and sum to 100 percent", async () => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  assert.deepEqual(must(await getRankingWeights(db)), DEFAULT_RANKING_WEIGHTS);
  const changed = { ...DEFAULT_RANKING_WEIGHTS, relevancy: 0.75, novelty: 0.09 };
  assert.equal((await setRankingWeights(db, changed)).ok, true);
  assert.deepEqual(must(await getRankingWeights(db)), changed);
  db.close();
});

test("invalid ranking weights are rejected", () => {
  assert.equal(validateRankingWeights({ ...DEFAULT_RANKING_WEIGHTS, userPreference: -0.01 }).ok, false);
  assert.equal(validateRankingWeights({ ...DEFAULT_RANKING_WEIGHTS, userPreference: 0.03 }).ok, false);
  assert.equal(validateRankingWeights(DEFAULT_RANKING_WEIGHTS).ok, true);
});
