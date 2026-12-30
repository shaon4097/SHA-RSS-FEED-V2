// Guarantee 5, Idempotent: doing it twice is the same as doing it once.

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ok } from "../../src/core/result.js";
import { initSchema } from "../../src/db/database.js";
import { countArticles, saveRefresh } from "../../src/db/articleRepo.js";
import { listFeeds, syncSeedFeeds } from "../../src/db/feedRepo.js";
import { must } from "../must.js";
import { fake, RSS, refresherFor, withClock } from "./helpers.js";

test("saving the same feed twice keeps one copy of each article", async () => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  must(await syncSeedFeeds(db, [{ id: "f1", name: "F", url: "http://f" }]));
  const data = { format: "rss" as const, name: "F", url: "http://f", articles: [{
    guid: "a", title: "A", link: "https://x/a", date: "", ts: 1, image: "", summary: "", body: "", author: "", tags: [], metaTags: [], keywords: [],
  }] };
  must(await saveRefresh(db, "f1", data));
  must(await saveRefresh(db, "f1", data));
  assert.equal(must(await countArticles(db, "f1")), 1);
});

test("syncing feeds.json twice, and migrating the schema twice, change nothing the second time", async () => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  must(await initSchema(db));
  const seeds = [{ id: "a", name: "A", url: "http://a" }];
  must(await syncSeedFeeds(db, seeds));
  const once = must(await listFeeds(db));
  must(await syncSeedFeeds(db, seeds));
  assert.deepEqual(must(await listFeeds(db)), once);
});

test("forgetting a feed twice is harmless", async () => {
  const { refresher, clock } = refresherFor(fake(() => Promise.resolve(ok(RSS))));
  await withClock(clock, refresher.refresh("f1"));
  await refresher.forget("f1");
  await refresher.forget("f1");
  assert.equal(refresher.machineOf("f1"), undefined);
});
