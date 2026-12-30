import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initSchema } from "../src/db/database.js";
import { bootstrapMedicalTermsJson, generateMedicalTermsJson } from "../src/feed/medicalTermsJson.js";
import { isRecord } from "../src/core/guards.js";
import { capture } from "../src/core/capture.js";
import { must } from "./must.js";

async function readExport(file: string): Promise<unknown> {
  const contents = await readFile(file, "utf8");
  return must(await capture("CONFIG_ERROR", "Could not parse exported vocabulary", () => {
    const parsed: unknown = JSON.parse(contents);
    return parsed;
  }));
}

function getCategory(data: unknown, category: string): Record<string, unknown> | null {
  if (!isRecord(data) || !isRecord(data["terms_by_category"])) return null;
  const terms = data["terms_by_category"][category];
  if (!Array.isArray(terms)) return null;
  const first: unknown = terms[0];
  return isRecord(first) ? first : null;
}

function getCategorySummary(data: unknown, category: string): Record<string, unknown> | null {
  if (!isRecord(data) || !isRecord(data["metadata"]) || !Array.isArray(data["metadata"]["category_summary"])) return null;
  for (const entry of data["metadata"]["category_summary"]) {
    if (isRecord(entry) && entry["category"] === category) return entry;
  }
  return null;
}

test("legacy JSON terms bootstrap once, deduplicate, then become an annotated SQLite export", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "medical-terms-json-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  const file = path.join(directory, "medical-terms.json");
  await writeFile(file, JSON.stringify(["Breast Cancer", "breast-cancer", "medical"]), "utf8");

  assert.equal(must(await bootstrapMedicalTermsJson(db, file)), 2);
  assert.equal(must(await generateMedicalTermsJson(db, file)), 2);
  const exported = await readExport(file);
  assert.ok(isRecord(exported));
  const metadata = exported["metadata"];
  assert.ok(isRecord(metadata));
  assert.equal(metadata["source_of_truth"], "rss.db:medical_terms + terminology_mappings");
  assert.equal(metadata["term_count"], 2);
  assert.deepEqual(metadata["sources"], ["Legacy medical terms JSON"]);
  assert.equal(metadata["schema_version"], 3);
  assert.equal(metadata["annotation_method"], "Category, specificity, and weight are app-derived heuristics; terminology code mappings retain source attribution.");
  assert.equal(metadata["category_review_threshold"], 100);
  const diseaseSummary = getCategorySummary(exported, "disease");
  assert.ok(diseaseSummary);
  assert.equal(diseaseSummary["term_count"], 1);
  const generalSummary = getCategorySummary(exported, "general");
  assert.ok(generalSummary);
  assert.equal(generalSummary["term_count"], 1);
  const disease = getCategory(exported, "disease");
  assert.ok(disease);
  assert.equal(disease["term"], "Breast Cancer");
  assert.equal(disease["normalized_term"], "breast cancer");
  assert.equal(disease["specificity"], "specific");
  assert.equal(disease["source_name"], "Legacy medical terms JSON");
  const generic = getCategory(exported, "general");
  assert.ok(generic);
  assert.equal(generic["term"], "medical");
  assert.equal(generic["specificity"], "generic");
  assert.equal(generic["weight"], 0.35);
  assert.equal(must(await bootstrapMedicalTermsJson(db, file)), 0);

  const restoredDb = new DatabaseSync(":memory:");
  must(await initSchema(restoredDb));
  t.after(() => restoredDb.close());
  assert.equal(must(await bootstrapMedicalTermsJson(restoredDb, file)), 2);
  const restoredTerm = restoredDb.prepare(`
    SELECT source_name, category, weight FROM medical_terms WHERE normalized_term = 'breast cancer'
  `).get();
  assert.ok(restoredTerm);
  assert.deepEqual(Object.values(restoredTerm), ["Legacy medical terms JSON", "disease", 1]);
});

test("medical-terms.json is regenerated from the SQLite vocabulary", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "medical-terms-json-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  const file = path.join(directory, "medical-terms.json");
  const updatedAt = new Date(0).toISOString();
  const insert = db.prepare(`
    INSERT INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run("Zebra", "zebra", "general", 0.75, "NLM MeSH RDF", "https://id.nlm.nih.gov/mesh/D1", '["zebra-like"]', '["Z"]', updatedAt);
  insert.run("alpha", "alpha", "disease", 1, "Local source", "https://example.test/alpha", '["illness"]', "[]", updatedAt);
  db.prepare(`
    INSERT INTO terminology_mappings
      (source, normalized_term, code, display, source_url, release, updated_at)
    VALUES ('WHO ICD-11', 'alpha', '1A00', 'Alpha disease', 'https://id.who.int/icd/entity/1', '2026-01', ?)
  `).run(updatedAt);

  assert.equal(must(await generateMedicalTermsJson(db, file)), 2);
  const firstExport = await readExport(file);
  assert.ok(isRecord(firstExport));
  const firstMetadata = firstExport["metadata"];
  assert.ok(isRecord(firstMetadata));
  assert.equal(firstMetadata["term_count"], 2);
  assert.equal(getCategorySummary(firstExport, "disease")?.["percent_of_total"], 50);
  const firstDisease = getCategory(firstExport, "disease");
  assert.ok(firstDisease);
  assert.equal(firstDisease["term"], "alpha");
  assert.deepEqual(firstDisease["synonyms"], ["illness"]);
  assert.deepEqual(firstDisease["terminology_codes"], [{
    source: "WHO ICD-11",
    code: "1A00",
    display: "Alpha disease",
    source_url: "https://id.who.int/icd/entity/1",
    release: "2026-01",
    updated_at: updatedAt,
  }]);
  const firstGeneral = getCategory(firstExport, "general");
  assert.ok(firstGeneral);
  assert.equal(firstGeneral["term"], "Zebra");
  assert.equal(firstGeneral["weight"], 0.75);
  assert.deepEqual(firstGeneral["abbreviations"], ["Z"]);

  insert.run("New Term", "new term", "general", 1, "Local source", "", "[]", "[]", updatedAt);
  assert.equal(must(await generateMedicalTermsJson(db, file)), 3);
  const updatedExport = await readExport(file);
  assert.ok(isRecord(updatedExport));
  const updatedMetadata = updatedExport["metadata"];
  assert.ok(isRecord(updatedMetadata));
  assert.equal(updatedMetadata["term_count"], 3);
  assert.deepEqual(updatedMetadata["sources"], ["Local source", "NLM MeSH RDF", "WHO ICD-11"]);
  assert.equal(getCategorySummary(updatedExport, "disease")?.["percent_of_total"], 33.33);
  const updatedGeneral = updatedExport["terms_by_category"];
  assert.ok(isRecord(updatedGeneral));
  assert.ok(Array.isArray(updatedGeneral["general"]));
  assert.equal(updatedGeneral["general"].length, 2);
  assert.equal(existsSync(`${file}.tmp`), false);

  const restoredDb = new DatabaseSync(":memory:");
  must(await initSchema(restoredDb));
  t.after(() => restoredDb.close());
  assert.equal(must(await bootstrapMedicalTermsJson(restoredDb, file)), 3);
  const restoredMapping = restoredDb.prepare(`
    SELECT source, code FROM terminology_mappings WHERE normalized_term = 'alpha'
  `).get();
  assert.deepEqual(restoredMapping && Object.values(restoredMapping), ["WHO ICD-11", "1A00"]);
});

test("an empty SQLite vocabulary does not erase the existing JSON file", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "medical-terms-json-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  const file = path.join(directory, "medical-terms.json");
  const original = '["existing vocabulary"]\n';
  await writeFile(file, original, "utf8");

  assert.equal(must(await generateMedicalTermsJson(db, file)), 0);
  assert.equal(await readFile(file, "utf8"), original);
});
