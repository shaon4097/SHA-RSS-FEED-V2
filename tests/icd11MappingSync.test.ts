import test from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { DatabaseSync } from "node:sqlite";
import { initSchema } from "../src/db/database.js";
import { syncIcd11Mappings } from "../src/feed/icd11MappingSync.js";
import { fetchIcd11AccessToken, icd11SearchUrl, searchIcd11Term } from "../src/feed/whoIcdApi.js";
import { ok } from "../src/core/result.js";
import { must } from "./must.js";

test("ICD-11 sync maps exact existing English terms in bounded batches", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  for (const term of ["heart disease", "heart failure", "diabetes"]) {
    db.prepare(`
      INSERT INTO medical_terms (term, normalized_term, updated_at)
      VALUES (?, ?, ?)
    `).run(term, term, new Date(0).toISOString());
  }
  const searched: string[] = [];
  const deps = {
    getAccessToken: () => Promise.resolve(ok("test-token")),
    searchTerm: (_token: string, term: string) => {
      searched.push(term);
      return Promise.resolve(ok({
        destinationEntities: term === "heart disease"
          ? [
            { title: "Heart disease", theCode: "1A00", id: "http://id.who.int/icd/entity/100" },
            { title: "Heart disease, unspecified", theCode: "1A01", id: "http://id.who.int/icd/entity/101" },
          ]
          : [],
      }));
    },
  };
  const now = 1_800_000_000_000;

  const first = await syncIcd11Mappings(db, deps, { now, batchSize: 2 });
  assert.deepEqual(first, { ok: true, value: { skipped: false, complete: false, mappedCount: 1 } });
  assert.deepEqual(searched, ["diabetes", "heart disease"]);
  const second = await syncIcd11Mappings(db, deps, { now: now + 1, batchSize: 2 });
  assert.deepEqual(second, { ok: true, value: { skipped: false, complete: true, mappedCount: 0 } });
  assert.deepEqual(searched, ["diabetes", "heart disease", "heart failure"]);
  const mapping = db.prepare(`
    SELECT source, normalized_term, code, display, source_url, release
    FROM terminology_mappings WHERE source = 'WHO ICD-11 MMS'
  `).get();
  assert.deepEqual(mapping && Object.values(mapping), [
    "WHO ICD-11 MMS", "heart disease", "1A00", "Heart disease", "https://id.who.int/icd/entity/100", "2026-01",
  ]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM terminology_mapping_attempts").get()?.["count"], 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM medical_terms").get()?.["count"], 3);
});

test("ICD-11 sync preserves existing mappings when API responses are malformed", async (t) => {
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
    VALUES ('WHO ICD-11 MMS', 'heart disease', 'OLD', 'Heart disease', '', '2025-01', ?)
  `).run(new Date(0).toISOString());

  const result = await syncIcd11Mappings(db, {
    getAccessToken: () => Promise.resolve(ok("test-token")),
    searchTerm: () => Promise.resolve(ok({ unexpected: [] })),
  }, { now: 1_800_000_000_000, batchSize: 1 });
  assert.equal(result.ok, false);
  assert.deepEqual(
    db.prepare("SELECT code FROM terminology_mappings WHERE source = 'WHO ICD-11 MMS'").all().map((row) => Object.values(row)),
    [["OLD"]],
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM terminology_mapping_attempts").get()?.["count"], 0);
});

test("WHO ICD-11 search URLs use the configured MMS release and preserve query text", () => {
  const url = new URL(icd11SearchUrl("2026-01", "heart disease & stroke"));
  assert.equal(url.origin, "https://id.who.int");
  assert.equal(url.pathname, "/icd/release/11/2026-01/mms/search");
  assert.equal(url.searchParams.get("q"), "heart disease & stroke");
  assert.equal(url.searchParams.get("medicalCodingMode"), "true");
});

test("WHO ICD API uses client credentials and the documented v2 English headers", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const requests: string[] = [];
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    requests.push(url);
    const headers = new Headers(init?.headers);
    if (url === "https://icdaccessmanagement.who.int/connect/token") {
      assert.equal(headers.get("Authorization"), `Basic ${Buffer.from("client:secret").toString("base64")}`);
      const requestBody = init?.body;
      assert.ok(requestBody instanceof URLSearchParams);
      if (requestBody instanceof URLSearchParams) {
        assert.equal(requestBody.get("scope"), "icdapi_access");
      }
      return Promise.resolve(new Response(JSON.stringify({ access_token: "mock-token" }), { status: 200 }));
    }
    assert.equal(headers.get("Authorization"), "Bearer mock-token");
    assert.equal(headers.get("API-Version"), "v2");
    assert.equal(headers.get("Accept-Language"), "en");
    return Promise.resolve(new Response(JSON.stringify({ destinationEntities: [] }), { status: 200 }));
  };

  const token = await fetchIcd11AccessToken("client", "secret");
  assert.deepEqual(token, { ok: true, value: "mock-token" });
  const result = await searchIcd11Term("mock-token", "heart disease");
  assert.deepEqual(result, { ok: true, value: { destinationEntities: [] } });
  assert.deepEqual(requests, [
    "https://icdaccessmanagement.who.int/connect/token",
    "https://id.who.int/icd/release/11/2026-01/mms/search?q=heart+disease&flatResults=true&medicalCodingMode=true",
  ]);
});
