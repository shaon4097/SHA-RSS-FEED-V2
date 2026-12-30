// Extra guarantee 10, Durable storage: what was saved is there after a restart, and opening an
// existing database again (or an older one) migrates it safely.

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../../src/db/database.js";
import { countArticles, saveRefresh } from "../../src/db/articleRepo.js";
import { must } from "../must.js";

test("articles saved before a restart are still there after it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rss-restart-"));
  fs.writeFileSync(path.join(dir, "feeds.json"), JSON.stringify([{ id: "f1", name: "F", url: "http://f" }]));
  const first = must(await openDb(dir));
  must(await saveRefresh(first, "f1", { format: "rss", name: "F", url: "http://f", articles: [{
    guid: "a", title: "A", link: "https://x/a", date: "", ts: Date.now(), image: "", summary: "", body: "", author: "", tags: [], metaTags: [], keywords: [],
  }] }));
  first.close();
  const second = must(await openDb(dir)); // the "restart"
  assert.equal(must(await countArticles(second, "f1")), 1);
  second.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a missing or broken feeds.json at start is a CONFIG_ERROR, not a crash", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rss-broken-"));
  const opened = await openDb(dir);
  assert.equal(!opened.ok && opened.error.code, "CONFIG_ERROR");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an older SQLite schema is migrated in place when the app opens it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rss-legacy-schema-"));
  const legacy = new DatabaseSync(path.join(dir, "rss.db"));
  legacy.exec(`
    CREATE TABLE feeds (id TEXT PRIMARY KEY, name TEXT, url TEXT, format TEXT, updated_at TEXT);
    INSERT INTO feeds (id, name, url) VALUES ('f1', 'F', 'http://f');
    CREATE TABLE articles (
      id INTEGER PRIMARY KEY,
      feed_id TEXT,
      guid TEXT,
      title TEXT,
      link TEXT,
      image TEXT,
      summary TEXT,
      body TEXT,
      date TEXT,
      ts INTEGER,
      author TEXT,
      UNIQUE (feed_id, guid)
    );
  `);
  legacy.close();

  const db = must(await openDb(dir));
  const articleColumns = db.prepare("SELECT name FROM pragma_table_info('articles')").all()
    .map((row) => row["name"]);
  assert.ok(articleColumns.includes("tags"));
  assert.ok(articleColumns.includes("meta_tags"));
  assert.ok(articleColumns.includes("keywords"));
  assert.ok(articleColumns.includes("open_count"));
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
