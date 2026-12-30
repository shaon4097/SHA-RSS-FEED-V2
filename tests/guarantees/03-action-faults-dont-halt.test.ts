// Guarantee 3, Action faults don't halt: one failing feed or one failing round does not stop the rest.

import test from "node:test";
import assert from "node:assert/strict";
import { manualClock } from "@fhr-den/symlab-fsm";
import { appError } from "../../src/core/errors.js";
import { err, ok } from "../../src/core/result.js";
import { settings } from "../../src/config/settings.js";
import { startPoller } from "../../src/feed/poller.js";
import { refreshRound } from "../../src/feed/rounds.js";
import { flush } from "./helpers.js";

test("a round goes on past a feed that fails, and reports both", async () => {
  const logged: string[] = [];
  const summary = await refreshRound(ok(["bad", "good"]), (id) =>
    Promise.resolve(id === "bad" ? err(appError("HTTP_ERROR", "403")) : ok(3)), (line) => logged.push(line));
  assert.deepEqual(summary, { refreshed: 1, failed: 1 });
  assert.match(logged[0] ?? "", /bad HTTP_ERROR/);
});

test("a polling round that crashes still ends, and the next round starts on time", async () => {
  const clock = manualClock();
  let rounds = 0;
  const poller = await startPoller(() => {
    rounds++;
    return Promise.reject(new Error("a bug in the round"));
  }, clock);
  assert.ok(poller.ok);
  await flush();
  assert.equal(poller.value.snapshot().state.name, "Sleeping");
  clock.advance(settings.refresh.intervalMs);
  await flush();
  assert.equal(rounds, 2);
});
