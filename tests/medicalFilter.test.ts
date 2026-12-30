import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMedicalArticle, scoreMedicalArticle } from "../src/feed/medicalFilter.js";
import { initSchema } from "../src/db/database.js";
import { evaluateStoredClassificationSamples, saveClassificationSample } from "../src/feed/classificationCorpus.js";
import { bootstrapMedicalTermsJson } from "../src/feed/medicalTermsJson.js";
import { loadMedicalTermIndex } from "../src/feed/medicalTermIndex.js";
import { normalizeMedicalText } from "../src/feed/phraseMatcher.js";
import { prepareStatement } from "../src/db/sql.js";
import { must } from "./must.js";

const article = (overrides: Partial<Parameters<typeof isMedicalArticle>[0]> = {}) => ({
  title: "",
  summary: "",
  tags: [],
  metaTags: [],
  keywords: [],
  ...overrides,
});

function addTerm(db: DatabaseSync, term: string, weight: number): void {
  prepareStatement(db, `
    INSERT INTO medical_terms (term, normalized_term, weight, updated_at)
    VALUES (?, ?, ?, ?)
  `).run(term, normalizeMedicalText(term), weight, new Date().toISOString());
}

test("medical article filter accepts database terms from metadata, including Chinese phrases", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  addTerm(db, "cardiology", 0.9);
  addTerm(db, "public health", 0.8);
  addTerm(db, "疾病", 1);
  const index = must(await loadMedicalTermIndex(db));

  assert.equal(isMedicalArticle(article({ title: "Cardiology research update" }), index), true);
  assert.equal(isMedicalArticle(article({ tags: ["Public Health"] }), index), true);
  assert.equal(isMedicalArticle(article({ title: "中国疾病治疗新进展" }), index), true);
});

test("medical article filter uses current database weights and ignores body-only mentions", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  addTerm(db, "rare condition", 0.9);
  const target = article({ title: "Rare-Condition research update" });
  const firstIndex = must(await loadMedicalTermIndex(db));
  assert.equal(scoreMedicalArticle(target, firstIndex), 0.9);
  assert.equal(isMedicalArticle(target, firstIndex, 0.3), true);

  prepareStatement(db, "UPDATE medical_terms SET weight = 0.1 WHERE normalized_term = 'rare condition'").run();
  const updatedIndex = must(await loadMedicalTermIndex(db));
  assert.equal(scoreMedicalArticle(target, updatedIndex), 0.1);
  assert.equal(isMedicalArticle(target, updatedIndex, 0.3), false);

  assert.equal(isMedicalArticle(article({
    title: "Celebrity lifestyle update",
    summary: "A film premiere and fashion event.",
    tags: ["Entertainment"],
    keywords: ["celebrity"],
  }), updatedIndex), false);
  const bodyOnlyMedicalMention = {
    ...article({
      title: "Celebrity lifestyle update",
      summary: "A film premiere and fashion event.",
    }),
    body: "The linked story mentions heart disease.",
  };
  assert.equal(isMedicalArticle(bodyOnlyMedicalMention, updatedIndex), false);
});

test("medical articles with entertainment metadata receive a soft penalty, not a hard rejection", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  addTerm(db, "cancer", 0.9);
  const index = must(await loadMedicalTermIndex(db));
  const celebrityHealthStory = article({
    title: "Celebrity cancer treatment update",
    tags: ["Entertainment", "Celebrity"],
  });

  const score = scoreMedicalArticle(celebrityHealthStory, index);
  assert.ok(score < 0.9 && score >= 0.3);
  assert.equal(isMedicalArticle(celebrityHealthStory, index), true);
});

interface FilterFixture {
  readonly id: string;
  readonly expected: boolean;
  readonly difficulty: "easy" | "medium" | "hard";
  readonly reason: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly metaTags: readonly string[];
  readonly keywords: readonly string[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isFilterFixture(value: unknown): value is FilterFixture {
  if (typeof value !== "object" || value === null) return false;
  return typeof Reflect.get(value, "id") === "string"
    && typeof Reflect.get(value, "expected") === "boolean"
    && (Reflect.get(value, "difficulty") === "easy"
      || Reflect.get(value, "difficulty") === "medium"
      || Reflect.get(value, "difficulty") === "hard")
    && typeof Reflect.get(value, "reason") === "string"
    && typeof Reflect.get(value, "title") === "string"
    && typeof Reflect.get(value, "summary") === "string"
    && isStringArray(Reflect.get(value, "tags"))
    && isStringArray(Reflect.get(value, "metaTags"))
    && isStringArray(Reflect.get(value, "keywords"));
}

test("medical filter evaluates the persisted SQLite FP/FN corpus", async (t) => {
  const file = path.resolve(import.meta.dirname, "../../tests/fixtures", "medical-filter-cases.json");
  const cases: unknown = JSON.parse(readFileSync(file, "utf8"));
  assert.ok(Array.isArray(cases));
  assert.ok(cases.every(isFilterFixture));
  const fixtures: FilterFixture[] = cases.filter(isFilterFixture);

  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  const termsFile = path.resolve(import.meta.dirname, "../../medical-terms.json");
  must(await bootstrapMedicalTermsJson(db, termsFile));

  for (const fixture of fixtures) {
    must(await saveClassificationSample(db, {
      id: fixture.id,
      title: fixture.title,
      summary: fixture.summary,
      tags: fixture.tags,
      metaTags: fixture.metaTags,
      keywords: fixture.keywords,
      expectedMedical: fixture.expected,
      split: "evaluation",
      difficulty: fixture.difficulty,
      rationale: fixture.reason,
      labelSource: "curated-bootstrap-v1",
    }));
  }

  const metrics = must(await evaluateStoredClassificationSamples(db));
  assert.equal(metrics.total, fixtures.length);
  assert.equal(metrics.falsePositive, 0);
  assert.equal(metrics.falseNegative, 0);
  assert.equal(metrics.precision, 1);
  assert.equal(metrics.recall, 1);
});
