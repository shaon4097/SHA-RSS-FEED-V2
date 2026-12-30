import test from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { initSchema } from "../src/db/database.js";
import { getFeed, listFeeds, syncSeedFeeds } from "../src/db/feedRepo.js";
import { countArticles } from "../src/db/articleRepo.js";
import { discoverFeedsFromRegistry } from "../src/feed/automaticDiscovery.js";
import { fixture } from "./fixtures.js";
import { must } from "./must.js";
import { ok } from "../src/core/result.js";

test("automatic discovery verifies advertised feeds and registers them once", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  must(await syncSeedFeeds(db, [{
    id: "publisher",
    name: "Publisher",
    url: "https://publisher.test/rss",
    topic: "medical",
    metadata: { country: "USA", publisher: "Publisher" },
  }]));
  const rss = fixture("rss.xml");
  let homepageRequests = 0;
  let feedRequests = 0;

  const first = must(await discoverFeedsFromRegistry(db, {
    fetchHomepage(url) {
      homepageRequests++;
      assert.equal(url, "https://publisher.test/");
      return Promise.resolve(ok(`<html><head><link rel="alternate" type="application/rss+xml" href="/news.xml"></head></html>`));
    },
    fetchFeed(url) {
      feedRequests++;
      assert.equal(url, "https://publisher.test/news.xml");
      return Promise.resolve(ok(rss));
    },
  }));
  assert.equal(first.checkedSites, 1);
  assert.equal(first.addedFeeds, 1);
  assert.equal(first.failures.length, 0);

  const discoveredId = `d-${crypto.createHash("sha256").update("https://publisher.test/news.xml").digest("hex").slice(0, 20)}`;
  const discovered = must(await getFeed(db, discoveredId));
  assert.ok(discovered);
  assert.equal(discovered?.url, "https://publisher.test/news.xml");
  assert.equal(discovered?.discovered_from, "https://publisher.test/");
  assert.equal(discovered?.topic, "medical");
  assert.ok(must(await countArticles(db, discovered.id)) > 0);

  const second = must(await discoverFeedsFromRegistry(db, {
    fetchHomepage() {
      homepageRequests++;
      return Promise.resolve(ok(""));
    },
    fetchFeed() {
      feedRequests++;
      return Promise.resolve(ok(rss));
    },
  }));
  assert.equal(second.checkedSites, 0);
  assert.equal(must(await listFeeds(db)).length, 2);
  assert.equal(homepageRequests, 1);
  assert.equal(feedRequests, 1);
});
