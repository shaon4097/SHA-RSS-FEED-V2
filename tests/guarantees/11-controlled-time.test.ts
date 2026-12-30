// Extra guarantee 11, Controlled time: every wait (retry delay, poll interval, timeouts) runs on
// an injected Scheduler. Tests use a manual clock, so time-based behaviour is exact and instant.

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { appError } from "../../src/core/errors.js";
import { err, ok } from "../../src/core/result.js";
import { settings } from "../../src/config/settings.js";
import { initSchema } from "../../src/db/database.js";
import { syncIcd11Mappings } from "../../src/feed/icd11MappingSync.js";
import { syncMeshTerms } from "../../src/feed/meshTerminologySync.js";
import { fake, flush, RSS, refresherFor } from "./helpers.js";
import { must } from "../must.js";

test("a retry happens exactly retryDelayMs after a failure, not a millisecond earlier", async () => {
  const deps = fake((_url, n) => Promise.resolve(n === 1 ? err(appError("FETCH_FAILED", "x", { retryable: true })) : ok(RSS)));
  const { refresher, clock } = refresherFor(deps);
  const answer = refresher.refresh("f1");
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(deps.fetched.length, 1);
  clock.advance(settings.refresh.retryDelayMs - 1);
  await flush();
  assert.equal(deps.fetched.length, 1);
  clock.advance(1);
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(deps.fetched.length, 2);
  assert.equal((await answer).ok, true);
});

test("MeSH and ICD pacing use the injected scheduler, not wall-clock timers", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  const delays: number[] = [];
  const scheduler = {
    schedule(delayMs: number, fire: () => void): () => void {
      delays.push(delayMs);
      fire();
      return () => undefined;
    },
  };
  const mesh = await syncMeshTerms(db, {
    fetchPage: (_offset, limit) => Promise.resolve(ok(limit === 1 && delays.length === 0
      ? JSON.stringify({
        results: {
          bindings: [
            { descriptor: { value: "https://id.nlm.nih.gov/mesh/D000001" }, label: { value: "Clinical Study" } },
          ],
        },
      })
      : JSON.stringify({ results: { bindings: [] } }))),
  }, { now: 1_800_000_000_000, pageSize: 1, maxPages: 2, minimumTerms: 1, scheduler });
  assert.equal(mesh.ok, true);
  assert.deepEqual(delays, [settings.terminology.meshRequestIntervalMs]);

  db.prepare(`
    INSERT INTO medical_terms (term, normalized_term, updated_at)
    VALUES ('alpha condition', 'alpha condition', ?), ('beta condition', 'beta condition', ?)
  `).run(new Date(0).toISOString(), new Date(0).toISOString());
  delays.length = 0;
  const icd = await syncIcd11Mappings(db, {
    getAccessToken: () => Promise.resolve(ok("token")),
    searchTerm: () => Promise.resolve(ok({ destinationEntities: [] })),
  }, { now: 1_800_000_000_000, batchSize: 2, scheduler });
  assert.equal(icd.ok, true);
  assert.deepEqual(delays, [settings.terminology.icdRequestIntervalMs]);
});
