// Extra guarantee 9, Bounded: time, retries, URLs tried and memory all have a ceiling.

import test from "node:test";
import assert from "node:assert/strict";
import { ok } from "../../src/core/result.js";
import { settings } from "../../src/config/settings.js";
import { fake, RSS, refresherFor, withClock } from "./helpers.js";

test("an HTML page advertising 50 feed links is tried at most maxFeedCandidates + 1 times", async () => {
  const links = Array.from({ length: 50 }, (_, i) => `<link rel="alternate" type="application/rss+xml" href="/f${i}.xml">`).join("");
  const page = `<!doctype html><html><head>${links}</head><body></body></html>`;
  const deps = fake(() => Promise.resolve(ok(page)));
  const { refresher, clock } = refresherFor(deps);
  const result = await withClock(clock, refresher.refresh("f1"));
  assert.equal(result.ok, false);
  assert.ok(deps.fetched.length <= settings.refresh.maxFeedCandidates + 1, `fetched ${deps.fetched.length}`);
});

test("a feed refreshed many times keeps only a few outcomes in memory", async () => {
  const { refresher, clock } = refresherFor(fake(() => Promise.resolve(ok(RSS))));
  for (let i = 0; i < 30; i++) await withClock(clock, refresher.refresh("f1"));
  const machine = refresher.machineOf("f1");
  assert.equal(machine?.snapshot().context.cycle, 30);
  assert.ok((machine?.snapshot().context.tried.length ?? 0) <= settings.refresh.maxFeedCandidates + 1);
});
