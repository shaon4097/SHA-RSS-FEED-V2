import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { must } from "./must.js";
import { initSchema } from "../src/db/database.js";
import { normalizeMedicalText } from "../src/feed/phraseMatcher.js";
import {
  evaluateStoredClassificationSamples,
  listClassificationSamples,
  saveClassificationSample,
  tuneMedicalFilterThresholdFromFeedback,
} from "../src/feed/classificationCorpus.js";
import { getMedicalFilterThreshold, setMedicalFilterThreshold } from "../src/feed/relevanceThreshold.js";
import { prepareStatement } from "../src/db/sql.js";

test("verified classification feedback persists prediction, label, and provenance", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  prepareStatement(db, `
    INSERT INTO medical_terms (term, normalized_term, weight, updated_at)
    VALUES (?, ?, ?, ?)
  `).run("cancer", normalizeMedicalText("cancer"), 1, new Date().toISOString());
  t.after(() => db.close());

  must(await saveClassificationSample(db, {
    id: "feedback-article-42",
    title: "Cancer therapy study reports improved survival",
    summary: "A randomized clinical trial reported results.",
    tags: ["oncology"],
    metaTags: [],
    keywords: ["cancer"],
    expectedMedical: false,
    predictedMedical: true,
    score: 1,
    articleId: 42,
    split: "feedback",
    difficulty: "user-verified",
    rationale: "",
    labelSource: "same-origin-user-feedback",
  }));

  const samples = must(await listClassificationSamples(db, "feedback"));
  assert.equal(samples.length, 1);
  assert.equal(samples[0]?.expectedMedical, false);
  assert.equal(samples[0]?.predictedMedical, true);
  assert.equal(samples[0]?.articleId, 42);
  assert.equal(samples[0]?.score, 1);
  assert.equal(samples[0]?.labelSource, "same-origin-user-feedback");
  const metrics = must(await evaluateStoredClassificationSamples(db, "feedback"));
  assert.equal(metrics.falsePositive, 1);
  const blockedTune = must(await tuneMedicalFilterThresholdFromFeedback(db));
  assert.equal(blockedTune.updated, false);
  assert.match(blockedTune.reason, /Need at least/);
});

test("feedback threshold tuning requires and passes held-out quality gates", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  must(await setMedicalFilterThreshold(db, 0.9));

  for (const expectedMedical of [true, false]) {
    for (let index = 0; index < 100; index++) {
      const score = expectedMedical ? 0.7 : 0.1;
      must(await saveClassificationSample(db, {
        id: `feedback-${expectedMedical ? "medical" : "nonmedical"}-${index}`,
        title: expectedMedical ? "Cancer treatment clinical trial" : "Sports league season update",
        summary: "",
        tags: [],
        metaTags: [],
        keywords: [],
        expectedMedical,
        predictedMedical: score >= 0.9,
        score,
        split: "feedback",
        difficulty: "user-verified",
        rationale: "",
        labelSource: "same-origin-user-feedback",
      }));
    }
  }

  const tuned = must(await tuneMedicalFilterThresholdFromFeedback(db));
  assert.equal(tuned.updated, true);
  assert.equal(tuned.current, 0.9);
  assert.equal(tuned.candidate, 0.7);
  assert.equal(tuned.candidateF1, 1);
  assert.equal(must(await getMedicalFilterThreshold(db)), 0.7);
});
