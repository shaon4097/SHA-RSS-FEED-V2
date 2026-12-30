// Guarantee 2, Always keeps working: after any failure the next request works, and nothing waits for ever.

import test from "node:test";
import assert from "node:assert/strict";
import { appError } from "../../src/core/errors.js";
import { err, ok } from "../../src/core/result.js";
import { settings } from "../../src/config/settings.js";
import { fake, RSS, refresherFor, withClock } from "./helpers.js";

test("after a failed refresh, the next refresh of the same feed works", async () => {
  const deps = fake((_url, n) => Promise.resolve(n === 1 ? err(appError("HTTP_ERROR", "403")) : ok(RSS)));
  const { refresher, clock } = refresherFor(deps);
  assert.equal((await withClock(clock, refresher.refresh("f1"))).ok, false);
  assert.deepEqual(await withClock(clock, refresher.refresh("f1")), { ok: true, value: 2 });
});

test("a download that never answers ends as FETCH_TIMEOUT, then the feed refreshes normally", async () => {
  let hang = true;
  const deps = fake(() => (hang ? new Promise(() => undefined) : Promise.resolve(ok(RSS))));
  const { refresher, clock } = refresherFor(deps);
  const first = await withClock(clock, refresher.refresh("f1"), settings.refresh.attemptLimitMs);
  assert.equal(!first.ok && first.error.code, "FETCH_TIMEOUT");
  hang = false;
  assert.equal((await withClock(clock, refresher.refresh("f1"))).ok, true);
});

test("a caller is never kept waiting past waitMs: it hears BUSY, and the refresh goes on", async () => {
  const deps = fake(() => new Promise(() => undefined));
  const { refresher, clock } = refresherFor(deps, undefined, 5_000);
  const answer = await withClock(clock, refresher.refresh("f1"), 1_000);
  assert.equal(!answer.ok && answer.error.code, "BUSY");
});
