// Dynamic feed config: feeds.json -> SQLite (priority, topic, metadata, chain), checked and re-synced.

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { must, nth } from "./must.js";
import { initSchema, loadSeedFeeds, readSeedFeeds } from "../src/db/database.js";
import {
  getFeed, listFeeds, feedIdsByPriority, recordFeedFailure, recordFeedSuccess, syncSeedFeeds,
} from "../src/db/feedRepo.js";
import {
  incrementArticleHits, listArticles, listArticlesByTag, listArticlesNeedingMetaTags, listMixedMedicalArticles,
  listRankableArticles,
  saveArticleMetaTags, saveRefresh,
} from "../src/db/articleRepo.js";
import { normalizeMedicalText } from "../src/feed/phraseMatcher.js";
import { prepareStatement } from "../src/db/sql.js";

async function memoryDb(): Promise<DatabaseSync> {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  const insertTerm = prepareStatement(db, `
    INSERT INTO medical_terms (term, normalized_term, weight, updated_at)
    VALUES (?, ?, 1, ?)
  `);
  const now = new Date().toISOString();
  for (const term of ["cardiology", "heart", "heart health", "heart disease", "cancer", "diabetes", "health", "public health"]) {
    insertTerm.run(term, normalizeMedicalText(term), now);
  }
  return db;
}

test("prepared SQL statements are cached per database connection", (t) => {
  const firstDb = new DatabaseSync(":memory:");
  const secondDb = new DatabaseSync(":memory:");
  t.after(() => {
    firstDb.close();
    secondDb.close();
  });
  const sql = "SELECT ? AS value";
  const first = prepareStatement(firstDb, sql);
  assert.equal(prepareStatement(firstDb, sql), first);
  assert.notEqual(prepareStatement(secondDb, sql), first);
  assert.equal(first.get(42)?.["value"], 42);
});

test("existing article tables migrate with separate webpage meta-tag columns", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE feeds (id TEXT PRIMARY KEY, name TEXT, url TEXT, format TEXT, updated_at TEXT);
    CREATE TABLE articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT, feed_id TEXT, guid TEXT,
      title TEXT, link TEXT, image TEXT, summary TEXT, body TEXT,
      date TEXT, ts INTEGER, author TEXT,
      UNIQUE (feed_id, guid)
    );
  `);
  must(await initSchema(db));
  const columns = db.prepare("PRAGMA table_info(articles)").all().map((column) => column["name"]);
  assert.ok(columns.includes("tags"));
  assert.ok(columns.includes("meta_tags"));
  assert.ok(columns.includes("meta_tags_checked_at"));
  assert.ok(columns.includes("keywords"));
});

function tempJson(content: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "feeds-")), "feeds.json");
  fs.writeFileSync(file, content);
  return file;
}

test("topic, metadata and chain are stored; defaults fill missing ones", async () => {
  const db = (await memoryDb());
  must(await syncSeedFeeds(db, [
    { id: "a", name: "A", url: "http://a", priority: 2, topic: "news", metadata: { language: "bn" }, chain: "direct" },
    { id: "b", name: "B", url: "http://b", priority: 1 },
  ]));
  const feeds = must(await listFeeds(db));
  const a = nth(feeds, 0);
  const b = nth(feeds, 1);
  assert.deepEqual([a.topic, a.metadata], ["news", { language: "bn" }]);
  assert.deepEqual([b.topic, b.metadata], ["general", {}]);
  assert.equal(must(await getFeed(db, "a"))?.chain, "direct");
  assert.equal(must(await getFeed(db, "b"))?.chain, "full");
  assert.deepEqual(must(await feedIdsByPriority(db)), ["b", "a"]);
});

test("feed health is recorded dynamically in the SQLite registry", async () => {
  const db = (await memoryDb());
  must(await syncSeedFeeds(db, [{ id: "a", name: "A", url: "http://a" }]));

  must(await recordFeedFailure(db, "a", "HTTP 503"));
  let feed = must(await getFeed(db, "a"));
  assert.equal(feed?.health_status, "degraded");
  assert.equal(feed?.failure_count, 1);
  assert.equal(feed?.last_error, "HTTP 503");

  must(await recordFeedFailure(db, "a", "HTTP 503"));
  feed = must(await getFeed(db, "a"));
  assert.equal(feed?.health_status, "failed");
  assert.equal(feed?.failure_count, 2);

  must(await recordFeedSuccess(db, "a", "2026-12-30T12:00:00.000Z"));
  feed = must(await getFeed(db, "a"));
  assert.equal(feed?.health_status, "healthy");
  assert.equal(feed?.failure_count, 0);
  assert.equal(feed?.last_success_at, "2026-12-30T12:00:00.000Z");
  assert.equal(feed?.last_error, null);
});

test("re-sync applies edits and drops feeds removed from feeds.json", async () => {
  const db = (await memoryDb());
  must(await syncSeedFeeds(db, [{ id: "a", name: "A", url: "http://a" }, { id: "b", name: "B", url: "http://b" }]));
  must(await syncSeedFeeds(db, [{ id: "a", name: "A2", url: "http://a", topic: "tech" }]));
  assert.deepEqual(must(await listFeeds(db)).map((f) => [f.id, f.name, f.topic]), [["a", "A2", "tech"]]);
});

test("loadSeedFeeds reads a valid feeds.json", async () => {
  const db = (await memoryDb());
  const r = (await loadSeedFeeds(db, tempJson(`[{ "id": "x", "name": "X", "url": "http://x", "topic": "health" }]`)));
  assert.deepEqual(r, { ok: true, value: 1 });
  assert.equal(nth(must(await listFeeds(db)), 0).topic, "health");
});

test("configured regional health feeds are unique and have no manually assigned priorities", async () => {
  const result = (await readSeedFeeds(path.resolve(import.meta.dirname, "../../feeds.json")));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.value.length >= 20);
  assert.ok(result.value.every((feed) => feed.priority === undefined));
  assert.equal(new Set(result.value.map((feed) => feed.url)).size, result.value.length);
  assert.ok(result.value.some((feed) => feed.id === "indian-express-health"));
  assert.ok(result.value.some((feed) => feed.id === "straits-times-life"));
  assert.ok(result.value.some((feed) => feed.id === "bmj"));
  assert.ok(!result.value.some((feed) =>
    ["bangladesh-health-scenario", "singapore-moh", "xinhua-health"].includes(feed.id)
  ));
});

test("broken or wrong-shaped feeds.json returns an error and keeps the old feeds", async () => {
  const db = (await memoryDb());
  must(await syncSeedFeeds(db, [{ id: "a", name: "A", url: "http://a" }]));

  assert.equal((await loadSeedFeeds(db, tempJson("[{ broken"))).ok, false);
  assert.equal((await readSeedFeeds(tempJson(`{"id":"x"}`))).ok, false);
  const badEntry = (await readSeedFeeds(tempJson(`[{ "id": "x", "name": "X", "url": 5 }]`)));
  assert.equal(!badEntry.ok && badEntry.error.message.startsWith("feeds.json entry 1"), true);
  assert.equal((await readSeedFeeds(tempJson(`[{ "id": "x", "name": "X", "url": "u", "metadata": { "n": 1 } }]`))).ok, false);

  assert.deepEqual(must(await listFeeds(db)).map((f) => f.id), ["a"]);
});

test("article tags, three-month filter, and open counts are persisted", async () => {
  const db = (await memoryDb());
  must(await syncSeedFeeds(db, [{ id: "medical", name: "Medical", url: "https://example.test/rss" }]));
  const recent = Date.now();
  const old = Date.now() - 120 * 24 * 60 * 60 * 1000;
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical",
    url: "https://example.test/rss",
    articles: [
      {
        guid: "recent", title: "Recent", link: "https://example.test/recent", date: new Date(recent).toISOString(),
        ts: recent, image: "", summary: "", body: "", author: "", tags: ["Cardiology"], metaTags: [], keywords: ["heart"],
      },
      {
        guid: "lifestyle", title: "Celebrity lifestyle update", link: "https://example.test/lifestyle",
        date: new Date(recent).toISOString(), ts: recent, image: "", summary: "A film premiere and fashion event.",
        body: "The story briefly mentions heart disease in an unrelated link.", author: "",
        tags: ["Entertainment"], metaTags: [], keywords: ["celebrity"],
      },
      {
        guid: "old", title: "Old", link: "https://example.test/old", date: new Date(old).toISOString(),
        ts: old, image: "", summary: "", body: "", author: "", tags: ["Cardiology"], metaTags: [], keywords: ["heart"],
      },
    ],
  })).ok, true);

  const article = must(await listArticles(db, "medical")).find((item) => item.title === "Recent");
  assert.ok(article);
  assert.equal(article.title, "Recent");
  assert.deepEqual(must(await listArticles(db, "medical")).map((item) => item.title), ["Recent"]);
  assert.deepEqual(must(await listArticlesByTag(db, "celebrity")).map((item) => item.title), []);
  assert.deepEqual(article.tags, ["Cardiology"]);
  assert.equal(article.hits, 0);
  assert.deepEqual(must(await listArticlesByTag(db, "cardiology")).map((item) => item.title), ["Recent"]);
  assert.deepEqual(must(await listArticlesByTag(db, "heart")).map((item) => item.title), ["Recent"]);
  assert.equal(must(await incrementArticleHits(db, article.id)), true);
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical",
    url: "https://example.test/rss",
    articles: [{
      guid: "recent", title: "Recent updated", link: "https://example.test/recent",
      date: new Date(recent).toISOString(), ts: recent, image: "", summary: "",
      body: "", author: "", tags: ["Cardiology"], metaTags: [], keywords: ["heart"],
    }],
  })).ok, true);
  assert.equal(nth(must(await listArticles(db, "medical", "hits")), 0).hits, 1);
  assert.equal(nth(must(await listArticles(db, "medical")), 0).title, "Recent updated");
});

test("hot article sort combines local opens with recency", async () => {
  const db = (await memoryDb());
  must(await syncSeedFeeds(db, [{ id: "medical", name: "Medical", url: "https://example.test/rss" }]));
  const now = Date.now();
  const makeArticle = (guid: string, daysOld: number) => {
    const ts = now - daysOld * 86_400_000;
    return {
      guid, title: guid, link: `https://example.test/${guid}`, date: new Date(ts).toISOString(),
      ts, image: "", summary: "", body: "", author: "", tags: ["cardiology"], metaTags: [], keywords: [],
    };
  };
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical",
    url: "https://example.test/rss",
    articles: [makeArticle("hot", 1), makeArticle("popular", 50), makeArticle("new", 0)],
  })).ok, true);
  for (let i = 0; i < 10; i++) assert.equal(must(await incrementArticleHits(db, 1)), true);
  for (let i = 0; i < 15; i++) assert.equal(must(await incrementArticleHits(db, 2)), true);

  assert.deepEqual(must(await listArticles(db, "medical", "hot")).map((article) => article.title), ["hot", "popular", "new"]);
  assert.deepEqual(must(await listArticles(db, "medical", "date")).map((article) => article.title), ["new", "hot", "popular"]);
});

test("cross-feed article lists keep only one copy of the same news", async () => {
  const db = (await memoryDb());
  must(await syncSeedFeeds(db, [
    { id: "first", name: "First News", url: "https://first.test/rss", topic: "medical" },
    { id: "second", name: "Second News", url: "https://second.test/rss", topic: "medical" },
  ]));
  const now = Date.now();
  const makeArticle = (guid: string, title: string, link: string, ts: number) => ({
    guid, title, link, date: new Date(ts).toISOString(), ts, image: "", summary: "",
    body: "", author: "", tags: ["cardiology"], metaTags: [], keywords: ["heart"],
  });

  assert.equal((await saveRefresh(db, "first", {
    format: "rss",
    name: "First News",
    url: "https://first.test/rss",
    articles: [
      makeArticle("one", "Heart disease update", "https://example.test/story?id=123&utm_source=rss", now),
      makeArticle("unique", "Unique cancer study", "https://example.test/cancer", now - 1000),
    ],
  })).ok, true);
  assert.equal((await saveRefresh(db, "second", {
    format: "rss",
    name: "Second News",
    url: "https://second.test/rss",
    articles: [
      makeArticle("copy", "Heart disease update", "https://example.test/story?id=123&fbclid=copy", now - 500),
      makeArticle("another", "Another diabetes report", "https://example.test/diabetes", now - 2000),
    ],
  })).ok, true);

  const mixed = must(await listMixedMedicalArticles(db, null, "date"));
  assert.deepEqual(mixed.map((article) => article.title), [
    "Heart disease update",
    "Unique cancer study",
    "Another diabetes report",
  ]);

  const ranked = must(await listRankableArticles(db, null));
  assert.equal(ranked.filter((article) => article.title === "Heart disease update").length, 1);
  assert.equal(ranked.length, 3);
});

test("mixed medical articles combine feeds, filter by country and keep source names", async () => {
  const db = (await memoryDb());
  must(await syncSeedFeeds(db, [
    { id: "usa", name: "USA Health", url: "https://usa.test/rss", topic: "medical", metadata: { country: "USA" } },
    { id: "uk", name: "UK Health", url: "https://uk.test/rss", topic: "medical", metadata: { country: "UK" } },
    { id: "general", name: "Added health feed", url: "https://general.test/rss", topic: "general" },
    { id: "reference", name: "Medical Terms Dataset", url: "local://dataset", topic: "reference" },
  ]));
  const now = Date.now();
  const article = (guid: string, title: string, ts: number) => ({
    guid, title, link: `https://example.test/${guid}`, date: new Date(ts).toISOString(),
    ts, image: "", summary: "", body: "", author: "", tags: ["cardiology"], metaTags: [], keywords: [],
  });
  for (const [feedId, name, ts] of [
    ["usa", "USA Health", now - 60_000],
    ["uk", "UK Health", now],
    ["general", "Added health feed", now - 30_000],
    ["reference", "Medical Terms Dataset", now - 15_000],
  ] as const) {
    assert.equal((await saveRefresh(db, feedId, {
      format: "rss",
      name,
      url: `https://${feedId}.test/rss`,
      articles: [article(feedId, `${name} heart health update`, ts)],
    })).ok, true);
  }

  assert.deepEqual(
    must(await listMixedMedicalArticles(db, "USA", "date")).map(({ title, feedName }) => [title, feedName]),
    [["USA Health heart health update", "USA Health"]],
  );
  assert.deepEqual(
    must(await listMixedMedicalArticles(db, null, "date")).map((item) => item.title),
    ["UK Health heart health update", "Added health feed heart health update", "USA Health heart health update"],
  );
  assert.equal(must(await listMixedMedicalArticles(db, "unknown", "hot")).length, 0);
});

test("webpage metadata is cached and missing images are looked up even with RSS tags", async () => {
  const db = (await memoryDb());
  must(await syncSeedFeeds(db, [{ id: "medical", name: "Medical", url: "https://example.test/rss" }]));
  const now = Date.now();
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical",
    url: "https://example.test/rss",
    articles: [
      {
        guid: "meta", title: "Heart health update", link: "https://example.test/meta", date: new Date(now).toISOString(),
        ts: now, image: "", summary: "", body: "", author: "", tags: [], metaTags: [], keywords: ["generated"],
      },
      {
        guid: "rss", title: "RSS tagged", link: "https://example.test/rss-item", date: new Date(now).toISOString(),
        ts: now, image: "", summary: "", body: "", author: "", tags: ["cardiology"], metaTags: [], keywords: [],
      },
    ],
  })).ok, true);

  const candidates = must(await listArticlesNeedingMetaTags(db, "medical", now, 86_400_000, 10));
  assert.deepEqual(candidates.map((item) => item.link).sort(), ["https://example.test/meta", "https://example.test/rss-item"]);
  const metaArticle = candidates.find((item) => item.link.endsWith("/meta"));
  const rssArticle = candidates.find((item) => item.link.endsWith("/rss-item"));
  assert.ok(metaArticle);
  assert.ok(rssArticle);
  assert.equal(must(await saveArticleMetaTags(db, metaArticle.id, ["heart health"], now)), true);
  assert.equal(must(await saveArticleMetaTags(db, rssArticle.id, [], now, "https://example.test/preview.jpg")), true);
  assert.equal(must(await listArticlesNeedingMetaTags(db, "medical", now, 86_400_000, 10)).length, 0);
  assert.deepEqual(must(await listArticles(db, "medical")).find((item) => item.title === "Heart health update")?.metaTags, ["heart health"]);
  assert.equal(must(await listArticles(db, "medical")).find((item) => item.title === "RSS tagged")?.image, "https://example.test/preview.jpg");
  assert.deepEqual(must(await listArticlesByTag(db, "heart health")).map((item) => item.title), ["Heart health update"]);
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical",
    url: "https://example.test/rss",
    articles: [{
      guid: "meta", title: "Heart health update revised", link: "https://example.test/meta",
      date: new Date(now).toISOString(), ts: now, image: "", summary: "",
      body: "", author: "", tags: [], metaTags: [], keywords: ["generated"],
    }],
  })).ok, true);
  assert.deepEqual(must(await listArticles(db, "medical")).find((item) => item.title === "Heart health update revised")?.metaTags, ["heart health"]);
});
