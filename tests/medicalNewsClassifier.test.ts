import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { initSchema } from "../src/db/database.js";
import { loadMedicalTermIndex } from "../src/feed/medicalTermIndex.js";
import { classifyMedicalNews } from "../src/feed/medicalNewsClassifier.js";
import { must } from "./must.js";

function article(title: string, summary = "", body = ""): {
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly metaTags: readonly string[];
  readonly keywords: readonly string[];
} {
  return { title, summary, body, tags: [], metaTags: [], keywords: [] };
}

test("medical-news classifier accepts clinical research with supporting terminology and evidence", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO medical_terms (term, normalized_term, category, weight, updated_at)
    VALUES ('clinical trial', 'clinical trial', 'general', 1, ?),
           ('cancer', 'cancer', 'disease', 1, ?)
  `).run(now, now);
  const terms = must(await loadMedicalTermIndex(db));

  const result = classifyMedicalNews(
    article("Clinical trial tests a new cancer treatment", "", "Researchers report findings from a randomized clinical trial."),
    { bm25: 0.9, context: 0.8, evidence: 0.8, candidateStrength: 1, terms: new Set(["clinical trial", "cancer"]) },
    terms,
  );
  assert.equal(result.decision, "accept");
  assert.equal(result.category, "clinical-research");
  assert.ok(result.score >= 75);
});

test("medical-news classifier rejects celebrity personal-health stories despite keyword matches", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  db.prepare(`
    INSERT INTO medical_terms (term, normalized_term, category, weight, updated_at)
    VALUES ('cancer', 'cancer', 'disease', 1, ?)
  `).run(new Date().toISOString());
  const terms = must(await loadMedicalTermIndex(db));

  const result = classifyMedicalNews(
    article("Actor reveals cancer diagnosis", "", "The actor shared a personal health update."),
    { bm25: 1, context: 0.4, evidence: 0, candidateStrength: 1, terms: new Set(["cancer"]) },
    terms,
  );
  assert.equal(result.decision, "reject");
  assert.equal(result.category, "celebrity-health-news");
  assert.equal(result.signals.celebrityPersonalHealth, true);
});

test("medical-news classifier sends weakly supported medical stories to review", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  db.prepare(`
    INSERT INTO medical_terms (term, normalized_term, category, weight, updated_at)
    VALUES ('hypertension', 'hypertension', 'disease', 1, ?)
  `).run(new Date().toISOString());
  const terms = must(await loadMedicalTermIndex(db));

  const result = classifyMedicalNews(
    article("New report discusses hypertension"),
    { bm25: 0.9, context: 0.5, evidence: 0, candidateStrength: 0.8, terms: new Set(["hypertension"]) },
    terms,
  );
  assert.equal(result.decision, "review");
  assert.ok(result.score >= 50 && result.score < 75);
});
