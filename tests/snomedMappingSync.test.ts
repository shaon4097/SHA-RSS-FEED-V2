import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initSchema } from "../src/db/database.js";
import { syncSnomedMappings } from "../src/feed/snomedMappingSync.js";
import { must } from "./must.js";

const HEADER = "id\teffectiveTime\tactive\tmoduleId\tconceptId\tlanguageCode\ttypeId\tterm\tcaseSignificanceId";
const SYNONYM = "900000000000013009";

function description(
  id: string,
  effectiveTime: string,
  active: string,
  conceptId: string,
  languageCode: string,
  typeId: string,
  term: string,
): string {
  return [id, effectiveTime, active, "900000000000207008", conceptId, languageCode, typeId, term, "900000000000448009"].join("\t");
}

test("SNOMED RF2 sync maps exact active English terms without changing ranking terms", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  const now = 1_800_000_000_000;
  for (const term of ["heart disease", "heart failure"]) {
    db.prepare(`
      INSERT INTO medical_terms (term, normalized_term, updated_at)
      VALUES (?, ?, ?)
    `).run(term, term, new Date(now).toISOString());
  }
  db.prepare(`
    INSERT INTO terminology_mappings
      (source, normalized_term, code, display, source_url, release, updated_at)
    VALUES ('curated source', 'heart disease', 'X1', 'Heart disease', '', 'v1', ?)
  `).run(new Date(now).toISOString());

  const directory = await mkdtemp(path.join(os.tmpdir(), "snomed-rf2-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "sct2_Description_Snapshot-en_INT_20250131.txt");
  await writeFile(file, [
    HEADER,
    description("1001", "20250131", "1", "100", "en", SYNONYM, "Heart disease"),
    description("1002", "20250131", "1", "200", "en", SYNONYM, "A phrase not in the local vocabulary"),
    description("1003", "20250131", "0", "300", "en", SYNONYM, "Heart failure"),
    description("1004", "20250131", "1", "400", "en", SYNONYM, "Heart failure"),
    description("1005", "20250131", "1", "500", "en", "900000000000003001", "Heart failure (disorder)"),
    description("1006", "20250131", "1", "600", "es", SYNONYM, "Heart disease"),
  ].join("\n"), "utf8");

  const result = await syncSnomedMappings(db, file, {
    now,
    intervalMs: 1,
    retryAfterMs: 0,
    minimumMappings: 1,
  });
  assert.deepEqual(result, { ok: true, value: { skipped: false, mappingCount: 2 } });
  const mappings = db.prepare(`
    SELECT source, normalized_term, code, display, source_url, release
    FROM terminology_mappings ORDER BY source, normalized_term, code
  `).all();
  assert.deepEqual(mappings.map((row) => Object.values(row)), [
    ["SNOMED CT", "heart disease", "100", "Heart disease", "https://snomed.info/id/100", "20250131"],
    ["SNOMED CT", "heart failure", "400", "Heart failure", "https://snomed.info/id/400", "20250131"],
    ["curated source", "heart disease", "X1", "Heart disease", "", "v1"],
  ]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM medical_terms").get()?.["count"], 2);
});

test("SNOMED RF2 sync keeps the previous mappings for malformed snapshots", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  db.prepare(`
    INSERT INTO medical_terms (term, normalized_term, updated_at)
    VALUES ('heart disease', 'heart disease', ?)
  `).run(new Date(0).toISOString());
  db.prepare(`
    INSERT INTO terminology_mappings
      (source, normalized_term, code, display, source_url, release, updated_at)
    VALUES ('SNOMED CT', 'heart disease', 'old-code', 'Heart disease', '', 'old', ?)
  `).run(new Date(0).toISOString());

  const directory = await mkdtemp(path.join(os.tmpdir(), "snomed-rf2-invalid-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "bad.txt");
  await writeFile(file, `${HEADER}\ninvalid row\n`, "utf8");

  const result = await syncSnomedMappings(db, file, {
    now: 1_800_000_000_000,
    minimumMappings: 1,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(
    db.prepare("SELECT code FROM terminology_mappings WHERE source = 'SNOMED CT'").all().map((row) => Object.values(row)),
    [["old-code"]],
  );
});
