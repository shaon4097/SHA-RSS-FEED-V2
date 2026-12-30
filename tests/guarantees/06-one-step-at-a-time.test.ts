// Guarantee 6, One step at a time: one refresh per feed at a time; polling rounds never overlap.

import test from "node:test";
import assert from "node:assert/strict";
import { manualClock } from "@fhr-den/symlab-fsm";
import { ok } from "../../src/core/result.js";
import { settings } from "../../src/config/settings.js";
import { startPoller } from "../../src/feed/poller.js";
import { fake, flush, RSS, refresherFor, withClock } from "./helpers.js";

test("two refreshes of one feed at once share one download and one answer", async () => {
  const deps = fake(() => Promise.resolve(ok(RSS)));
  const { refresher, clock } = refresherFor(deps);
  const [first, second] = await withClock(clock, Promise.all([refresher.refresh("f1"), refresher.refresh("f1")]));
  assert.deepEqual(first, second);
  assert.equal(deps.fetched.length, 1);
});

test("a polling round slower than the interval never overlaps the next one", async () => {
  const clock = manualClock();
  let running = 0;
  let most = 0;
  let finishRound: () => void = () => undefined;
  const poller = await startPoller(() => {
    running++;
    most = Math.max(most, running);
    return new Promise<void>((resolve) => {
      finishRound = () => {
        running--;
        resolve();
      };
    });
  }, clock);
  assert.ok(poller.ok);
  clock.advance(settings.refresh.intervalMs * 3); // the round is still running: no new round may start
  await flush();
  assert.equal(most, 1);
  finishRound();
  await flush();
  clock.advance(settings.refresh.intervalMs);
  await flush();
  assert.equal(poller.value.snapshot().context.rounds, 2);
  assert.equal(most, 1);
});
