import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { must } from "./must.js";
import { initSchema } from "../src/db/database.js";
import {
  evaluateThreshold,
  getRelevanceThreshold,
  setRelevanceThreshold,
  tuneRelevanceThreshold,
} from "../src/feed/relevanceThreshold.js";

test("relevance threshold loads from SQLite and validates updates", async () => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  assert.equal(must(await getRelevanceThreshold(db)), 0.30);
  assert.equal(must(await setRelevanceThreshold(db, 0.42)), 0.42);
  assert.equal(must(await getRelevanceThreshold(db)), 0.42);
  assert.equal((await setRelevanceThreshold(db, 1.2)).ok, false);
  db.close();
});

test("threshold tuning maximizes F1 and respects false-positive ceilings", () => {
  const samples = [
    { score: 0.9, expected: true },
    { score: 0.8, expected: true },
    { score: 0.7, expected: false },
    { score: 0.6, expected: false },
  ];
  const tuned = tuneRelevanceThreshold(samples, { maxFalsePositiveRate: 0.25 });
  assert.equal(tuned.threshold, 0.8);
  assert.equal(tuned.falsePositiveRate, 0);
  assert.equal(tuned.f1, 1);

  const metrics = evaluateThreshold(samples, 0.7);
  assert.equal(metrics.falsePositiveRate, 0.5);
  assert.equal(metrics.falseNegativeRate, 0);
});
