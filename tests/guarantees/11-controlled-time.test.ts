// Extra guarantee 11, Controlled time: every wait (retry delay, poll interval, timeouts) runs on
// an injected Scheduler. Tests use a manual clock, so time-based behaviour is exact and instant.

import test from "node:test";
import assert from "node:assert/strict";
import { appError } from "../../src/core/errors.js";
import { err, ok } from "../../src/core/result.js";
import { settings } from "../../src/config/settings.js";
import { fake, flush, RSS, refresherFor } from "./helpers.js";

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
