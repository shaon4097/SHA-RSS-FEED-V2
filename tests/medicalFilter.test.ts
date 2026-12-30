import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isMedicalArticle } from "../src/feed/medicalFilter.js";
import { initSchema } from "../src/db/database.js";
import { evaluateStoredClassificationSamples, saveClassificationSample } from "../src/feed/classificationCorpus.js";
import { must } from "./must.js";

const article = (overrides: Partial<Parameters<typeof isMedicalArticle>[0]> = {}) => ({
  title: "",
  summary: "",
  tags: [],
  metaTags: [],
  keywords: [],
  ...overrides,
});

test("medical article filter accepts health content from article metadata", () => {
  assert.equal(isMedicalArticle(article({ title: "Cardiology research update" })), true);
  assert.equal(isMedicalArticle(article({ tags: ["Public Health"] })), true);
  assert.equal(isMedicalArticle(article({ title: "中国疾病治疗新进展" })), true);
});

test("medical article filter excludes unrelated stories and body-only mentions", () => {
  assert.equal(isMedicalArticle(article({
    title: "Celebrity lifestyle update",
    summary: "A film premiere and fashion event.",
    tags: ["Entertainment"],
    keywords: ["celebrity"],
  })), false);
  const bodyOnlyMedicalMention = {
    ...article({
    title: "Celebrity lifestyle update",
      summary: "A film premiere and fashion event.",
    }),
    body: "The linked story mentions heart disease.",
  };
  assert.equal(isMedicalArticle(bodyOnlyMedicalMention), false);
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
