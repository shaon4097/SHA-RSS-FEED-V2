import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { must } from "./must.js";
import { settings } from "../src/config/settings.js";
import { initSchema } from "../src/db/database.js";
import { saveRefresh } from "../src/db/articleRepo.js";
import { syncSeedFeeds } from "../src/db/feedRepo.js";
import { rankMedicalArticles } from "../src/feed/ranking.js";

async function prepareDb(t: { after: (fn: () => void) => void }, feedId: string) {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  must(await syncSeedFeeds(db, [{
    id: feedId, name: "Medical source", url: `https://${feedId}.test/rss`, topic: "medical",
  }]));
  db.prepare(`
    INSERT INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES ('heart failure', 'heart failure', 'disease', 0.9, 'test', '', '[]', '[]', ?)
  `).run(new Date().toISOString());
  return db;
}

function rawArticle(guid: string, title: string, now: number) {
  return {
    guid, title, link: `https://medical.test/${guid}`, date: new Date(now).toISOString(),
    ts: now, image: "", summary: "", body: "", author: "", tags: [], metaTags: [], keywords: [],
  };
}

test("ranking stores and reuses a persistent article term index", async (t) => {
  const db = await prepareDb(t, "medical");
  const now = Date.now();
  must(await saveRefresh(db, "medical", {
    format: "rss", name: "Medical source", url: "https://medical.test/rss",
    articles: [rawArticle("a", "Heart failure update", now)],
  }));

  must(await rankMedicalArticles(db, [], now));
  const first = db.prepare("SELECT article_id, term, title_count FROM article_term_postings").all();
  assert.equal(first.length, 1);
  assert.equal(first[0]?.["term"], "heart failure");
  assert.equal(first[0]?.["title_count"], 1);

  must(await rankMedicalArticles(db, [], now));
  const second = db.prepare("SELECT article_id, term, title_count FROM article_term_postings").all();
  assert.deepEqual(second, first);
});

test("BM25 corpus statistics cover all stored medical articles, not only capped candidates", async (t) => {
  const db = await prepareDb(t, "medical");
  const now = Date.now();
  const originalLimit = settings.ranking.maxCandidates;
  settings.ranking.maxCandidates = 2;
  t.after(() => { settings.ranking.maxCandidates = originalLimit; });
  must(await saveRefresh(db, "medical", {
    format: "rss", name: "Medical source", url: "https://medical.test/rss",
    articles: [0, 1, 2, 3].map((index) => rawArticle(`item-${index}`, `Heart failure study ${index}`, now - index)),
  }));

  const ranked = must(await rankMedicalArticles(db, [], now));
  assert.equal(ranked.length, 2);
  const state = db.prepare("SELECT document_count FROM article_term_index_state WHERE id = 1").get();
  assert.equal(state?.["document_count"], 4);
  const postings = db.prepare("SELECT COUNT(*) AS c FROM article_term_postings WHERE term = 'heart failure'").get();
  assert.equal(postings?.["c"], 4);
});

test("a saved article update replaces its stored term postings", async (t) => {
  const db = await prepareDb(t, "medical");
  const now = Date.now();
  must(await saveRefresh(db, "medical", {
    format: "rss", name: "Medical source", url: "https://medical.test/rss",
    articles: [rawArticle("a", "Heart failure update", now)],
  }));
  must(await rankMedicalArticles(db, [], now));

  must(await saveRefresh(db, "medical", {
    format: "rss", name: "Medical source", url: "https://medical.test/rss",
    articles: [rawArticle("a", "Routine checkup update", now)],
  }));
  must(await rankMedicalArticles(db, [], now));
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM article_term_postings").get()?.["c"], 0);
  const state = db.prepare("SELECT document_count FROM article_term_index_state WHERE id = 1").get();
  assert.equal(state?.["document_count"], 1);
});
