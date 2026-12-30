import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { initSchema } from "../src/db/database.js";
import { meshSparqlUrl, syncMeshTerms } from "../src/feed/meshTerminologySync.js";
import { must } from "./must.js";
import { ok } from "../src/core/result.js";

function sparqlPage(rows: readonly (readonly [string, string])[]): string {
  return JSON.stringify({
    results: {
      bindings: rows.map(([id, label]) => ({
        descriptor: { type: "uri", value: `http://id.nlm.nih.gov/mesh/${id}` },
        label: { type: "literal", value: label },
      })),
    },
  });
}

function insertTerm(db: DatabaseSync, term: string, source: string): void {
  db.prepare(`
    INSERT INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES (?, ?, 'general', 1.0, ?, '', '[]', '[]', ?)
  `).run(term, term.toLowerCase(), source, new Date(0).toISOString());
}

test("MeSH sync pages active terms and atomically replaces only its own vocabulary", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  insertTerm(db, "obsolete term", "NLM MeSH RDF");
  insertTerm(db, "curated term", "curated");
  const offsets: number[] = [];

  const result = await syncMeshTerms(db, {
    fetchPage(offset, limit) {
      offsets.push(offset);
      assert.equal(limit, 2);
      return Promise.resolve(ok(offset === 0
        ? sparqlPage([["D000001", "Heart Disease"], ["D000002", "Lung Disease"]])
        : sparqlPage([["D000003", "Kidney Disease"]])));
    },
  }, { now: 1_800_000_000_000, pageSize: 2, minimumTerms: 2 });

  assert.deepEqual(result, { ok: true, value: { skipped: false, termCount: 3 } });
  assert.deepEqual(offsets, [0, 2]);
  const rows = db.prepare("SELECT term, source_name FROM medical_terms ORDER BY term COLLATE NOCASE").all()
    .map((row) => Object.values(row));
  assert.deepEqual(rows, [
    ["curated term", "curated"],
    ["Heart Disease", "NLM MeSH RDF"],
    ["Kidney Disease", "NLM MeSH RDF"],
    ["Lung Disease", "NLM MeSH RDF"],
  ]);

  const skipped = await syncMeshTerms(db, {
    fetchPage: () => Promise.resolve(ok("")),
  }, { now: 1_800_000_000_001, pageSize: 2, minimumTerms: 2 });
  assert.deepEqual(skipped, { ok: true, value: { skipped: true, termCount: 0 } });
});

test("MeSH sync preserves the previous vocabulary when a fetched page is malformed", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  insertTerm(db, "existing term", "NLM MeSH RDF");

  const result = await syncMeshTerms(db, {
    fetchPage: () => Promise.resolve(ok(JSON.stringify({
      results: { bindings: [{ label: "missing descriptor" }] },
    }))),
  }, { now: 1_800_000_000_000, pageSize: 2, minimumTerms: 1 });

  assert.equal(result.ok, false);
  assert.deepEqual(db.prepare("SELECT term FROM medical_terms").all().map((row) => Object.values(row)), [["existing term"]]);
  assert.equal(db.prepare("SELECT last_success_at FROM terminology_sync_state WHERE source = 'NLM MeSH RDF'").get()?.["last_success_at"], null);
});

test("MeSH SPARQL requests use bounded pagination and subclass inference", () => {
  const request = new URL(meshSparqlUrl(2000, 1000));
  assert.equal(request.origin, "https://id.nlm.nih.gov");
  assert.equal(request.pathname, "/mesh/sparql");
  assert.equal(request.searchParams.get("offset"), "2000");
  assert.equal(request.searchParams.get("limit"), "1000");
  assert.equal(request.searchParams.get("inference"), "true");
});
