import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { must, nth } from "./must.js";
import { settings } from "../src/config/settings.js";
import { initSchema } from "../src/db/database.js";
import { incrementArticleHits, saveRefresh } from "../src/db/articleRepo.js";
import { syncSeedFeeds } from "../src/db/feedRepo.js";
import type { RankedArticleResponse } from "../src/api/types.js";
import { rankMedicalArticles } from "../src/feed/ranking.js";
import { DEFAULT_RANKING_WEIGHTS } from "../src/feed/rankingWeights.js";
import { classifyMedicalTerm } from "../src/feed/termMetadata.js";

async function getRankedArticles(
  db: DatabaseSync,
  interests: string[],
  now?: number,
): Promise<RankedArticleResponse[]> {
  const insertTerm = db.prepare(`
    INSERT OR IGNORE INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES (?, ?, 'general', ?, 'test', '', '[]', '[]', ?)
  `);
  const testTerms = [
    "health", "medical", "clinical", "cardiology", "heart", "oncology", "cancer",
    "disease", "research", "precision medicine", "therapy", "medicine",
  ];
  for (const term of testTerms) {
    insertTerm.run(term, term, classifyMedicalTerm(term).weight, new Date(now ?? Date.now()).toISOString());
  }
  const result = (await rankMedicalArticles(db, interests, now));
  assert.equal(result.ok, true);
  return result.ok ? result.value : [];
}

test("medical ranking applies the configured weights and profile interests", async () => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  must(await syncSeedFeeds(db, [
    {
      id: "medical", name: "Medical source", url: "https://medical.test/rss", topic: "medical",
      metadata: { sourceType: "core-journal" },
    },
    { id: "drug", name: "Drug source", url: "https://drug.test/rss", topic: "drug" },
    { id: "discovery", name: "Discovery source", url: "https://discovery.test/rss", topic: "discovery" },
    { id: "general", name: "General source", url: "https://general.test/rss", topic: "general" },
    { id: "reference", name: "Medical Terms Dataset", url: "local://dataset", topic: "reference" },
  ]));
  const now = Date.now();
  const article = (
    guid: string, title: string, ts: number, tags: string[], keywords: string[], metaTags: string[] = [],
    body = "",
  ) => ({
    guid, title, link: `https://medical.test/${guid}`, date: new Date(ts).toISOString(),
    ts, image: "", summary: "", body, author: "", tags, metaTags, keywords,
  });
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical source",
    url: "https://medical.test/rss",
    articles: [
      article("cardio", "Cardiology update", now - 86_400_000, ["cardiology"], ["heart", "clinical"], ["precision medicine"]),
      article("oncology", "Oncology update", now - 60 * 86_400_000, ["oncology"], ["cancer", "clinical"]),
      article("low-relevance", "Celebrity health update", now, ["health"], ["music", "tour", "celebrity", "fashion"]),
      article("celebrity", "Celebrity and fashion update", now, ["entertainment"], ["film premiere"]),
    ],
  })).ok, true);
  assert.equal((await saveRefresh(db, "general", {
    format: "rss",
    name: "General source",
    url: "https://general.test/rss",
    articles: [article("general", "General health", now, ["health"], [])],
  })).ok, true);
  for (const [feedId, name] of [["drug", "Drug source"], ["discovery", "Discovery source"]] as const) {
    assert.equal((await saveRefresh(db, feedId, {
      format: "rss",
      name,
      url: `https://${feedId}.test/rss`,
      articles: [article(feedId, `${feedId} article`, now, ["clinical"], ["research"])],
    })).ok, true);
  }
  assert.equal((await saveRefresh(db, "reference", {
    format: "rss",
    name: "Medical Terms Dataset",
    url: "local://dataset",
    articles: [article("term", "Cardiology clinical term", now, ["clinical"], ["research"])],
  })).ok, true);
  assert.equal(must(await incrementArticleHits(db, 1)), true);

  const ranked = (await getRankedArticles(db, ["precision medicine"], now));
  assert.equal(ranked.length, 4);
  assert.ok(ranked.every((item) =>
    item.classification.score >= 0
    && item.classification.score <= 100
    && item.classification.decision !== "reject",
  ));
  assert.ok(ranked.every((item) => item.title !== "Celebrity and fashion update"));
  assert.deepEqual(new Set(ranked.map((item) => item.feedName)), new Set(["Medical source", "Drug source", "Discovery source"]));
  assert.ok(ranked.every((item) => item.feedName !== "General source"));
  assert.ok(ranked.every((item) => item.feedName !== "Medical Terms Dataset"));
  const cardiology = ranked.find((item) => item.title === "Cardiology update");
  assert.ok(cardiology);
  assert.equal(cardiology.scoreBreakdown.userPreference, 1);
  assert.equal(cardiology.scoreBreakdown.systemPreference, 1);
  assert.equal(nth(ranked, 0).scoreBreakdown.pageRank, 1);
  assert.ok(ranked.every((item) => item.score >= 0.1 && item.score <= 0.99));
  assert.equal(nth(ranked, 0).score, 0.99);
  assert.equal(ranked.at(-1)?.score, 0.1);
  const weights = DEFAULT_RANKING_WEIGHTS;
  const breakdown = nth(ranked, 0).scoreBreakdown;
  const weightedAverage = breakdown.relevancy * weights.relevancy
    + breakdown.novelty * weights.novelty
    + breakdown.timeRelevancy * weights.timeRelevancy
    + breakdown.pageRank * weights.pageRank
    + breakdown.systemPreference * weights.systemPreference
    + breakdown.userPreference * weights.userPreference;
  assert.ok(weightedAverage >= 0 && weightedAverage <= 1);
});

test("medical ranking caps the candidate set before scoring", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  must(await syncSeedFeeds(db, [
    { id: "medical", name: "Medical source", url: "https://medical.test/rss", topic: "medical" },
  ]));
  const now = Date.now();
  const originalLimit = settings.ranking.maxCandidates;
  settings.ranking.maxCandidates = 2;
  const insertTerm = db.prepare(`
    INSERT OR REPLACE INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES (?, ?, 'general', 1.0, 'test', '', '[]', '[]', ?)
  `);
  insertTerm.run("cardiology", "cardiology", new Date(now).toISOString());
  insertTerm.run("heart", "heart", new Date(now).toISOString());
  t.after(() => {
    settings.ranking.maxCandidates = originalLimit;
    db.close();
  });
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical source",
    url: "https://medical.test/rss",
    articles: [0, 1, 2].map((index) => ({
      guid: `item-${index}`, title: `Cardiology study ${index}`, link: `https://medical.test/${index}`,
      date: new Date(now - index).toISOString(), ts: now - index, image: "", summary: "",
      body: "", author: "", tags: ["cardiology"], metaTags: [], keywords: ["heart"],
    })),
  })).ok, true);
  assert.equal(must(await rankMedicalArticles(db, [], now)).length, 2);
});

test("ranking can retain a clinical article whose medical concept appears in the body", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  must(await syncSeedFeeds(db, [
    { id: "medical", name: "Medical source", url: "https://medical.test/rss", topic: "medical" },
  ]));
  const now = Date.now();
  db.prepare(`
    INSERT INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES ('myocardial infarction', 'myocardial infarction', 'disease', 1, 'test', '', '[]', '[]', ?)
  `).run(new Date(now).toISOString());
  must(await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical source",
    url: "https://medical.test/rss",
    articles: [{
      guid: "body-only-clinical-term",
      title: "A new clinical report",
      link: "https://medical.test/body-only",
      date: new Date(now).toISOString(),
      ts: now,
      image: "",
      summary: "Researchers report a new treatment result.",
      body: "A clinical trial evaluates treatment for myocardial infarction.",
      author: "",
      tags: [],
      metaTags: [],
      keywords: [],
    }],
  }));

  const ranked = must(await rankMedicalArticles(db, [], now));
  assert.equal(ranked.length, 1);
  assert.ok(nth(ranked, 0).scoreBreakdown.clinicalBm25 > 0);
  assert.ok(nth(ranked, 0).scoreBreakdown.context > 0);
  assert.ok(nth(ranked, 0).scoreBreakdown.evidence > 0);
});

test("medical ranking returns no preference boost without profile interests", async () => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  must(await syncSeedFeeds(db, [
    { id: "medical", name: "Medical source", url: "https://medical.test/rss", topic: "medical" },
  ]));
  const now = Date.now();
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical source",
    url: "https://medical.test/rss",
    articles: [{
      guid: "one", title: "Article", link: "https://medical.test/one",
      date: new Date(now).toISOString(), ts: now, image: "", summary: "",
      body: "", author: "", tags: ["cardiology"], metaTags: [], keywords: ["heart"],
    }],
  })).ok, true);
  const ranked = nth(await getRankedArticles(db, [], now), 0);
  assert.equal(ranked.scoreBreakdown.userPreference, 0.5);
  assert.equal(ranked.score, 0.99);
  const partialInterestMatch = nth(await getRankedArticles(db, ["cardio"], now), 0);
  assert.equal(partialInterestMatch.scoreBreakdown.userPreference, 1);
});

test("medical ranking uses article title references for PageRank, not local opens", async () => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  must(await syncSeedFeeds(db, [
    { id: "medical", name: "Medical source", url: "https://medical.test/rss", topic: "medical" },
  ]));
  const now = Date.now();
  const article = (guid: string, title: string, daysOld: number, body = "") => {
    const ts = now - daysOld * 86_400_000;
    return {
      guid, title, link: `https://medical.test/${guid}`, date: new Date(ts).toISOString(),
      ts, image: "", summary: "", body, author: "", tags: ["cardiology"], metaTags: [], keywords: ["heart"],
    };
  };
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical source",
    url: "https://medical.test/rss",
    articles: [
      article("target", "Target medical clinical study", 1),
      article("source", "Source medical clinical study", 2, "This article references Target medical clinical study."),
      article("unlinked", "Unlinked medical clinical study", 0),
    ],
  })).ok, true);
  for (let i = 0; i < 20; i++) assert.equal(must(await incrementArticleHits(db, 2)), true);

  const ranked = (await getRankedArticles(db, [], now));
  const target = ranked.find((item) => item.title === "Target medical clinical study");
  const source = ranked.find((item) => item.title === "Source medical clinical study");
  assert.ok(target);
  assert.ok(source);
  assert.ok(target.scoreBreakdown.pageRank > source.scoreBreakdown.pageRank);
  assert.ok(Math.abs(target.scoreBreakdown.timeRelevancy - Math.exp(-1)) < 1e-12);
  assert.equal(source.scoreBreakdown.novelty, 1);
  assert.ok(target.scoreBreakdown.timeRelevancy < (ranked.find((item) => item.title.startsWith("Unlinked"))?.scoreBreakdown.timeRelevancy ?? 0));
  assert.ok(ranked.every((item) => item.scoreBreakdown.userPreference === 0.5));
});

test("medical PageRank preserves normalized title matching and ignores ambiguous or self links", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  must(await syncSeedFeeds(db, [
    { id: "medical", name: "Medical source", url: "https://medical.test/rss", topic: "medical" },
  ]));
  const now = Date.now();
  const article = (guid: string, title: string, body = "") => ({
    guid, title, link: `https://medical.test/${guid}`, date: new Date(now).toISOString(),
    ts: now, image: "", summary: "", body, author: "", tags: ["cardiology"], metaTags: [], keywords: ["heart"],
  });
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical source",
    url: "https://medical.test/rss",
    articles: [
      article("heart", "Heart"),
      article("heart-disease", "Heart disease"),
      article("source", "Clinical study source", "This mentions HEART-disease in one sentence."),
      article("duplicate-one", "Rare disease duplicate"),
      article("duplicate-two", "Rare disease duplicate"),
      article("duplicate-source", "Clinical duplicate source", "Rare disease duplicate"),
      article("self", "Clinical self reference", "Clinical self reference"),
      article("unlinked", "Unlinked disease"),
    ],
  })).ok, true);

  const ranked = await getRankedArticles(db, [], now);
  const pageRank = (title: string) => {
    const item = ranked.find((candidate) => candidate.title === title);
    assert.ok(item, `Expected article "${title}" to be ranked`);
    return item.scoreBreakdown.pageRank;
  };
  assert.ok(pageRank("Heart") > pageRank("Clinical study source"));
  assert.ok(pageRank("Heart disease") > pageRank("Clinical study source"));
  assert.equal(pageRank("Rare disease duplicate"), pageRank("Clinical duplicate source"));
  assert.equal(pageRank("Clinical duplicate source"), pageRank("Clinical self reference"));
  assert.equal(pageRank("Clinical self reference"), pageRank("Unlinked disease"));
});

test("medical relevance reads stored term weights and reflects database updates immediately", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  must(await syncSeedFeeds(db, [{
    id: "weighted-medical",
    name: "Weighted medical source",
    url: "https://weighted-medical.test/rss",
    topic: "medical",
  }]));
  const now = Date.now();
  must(await saveRefresh(db, "weighted-medical", {
    format: "rss",
    name: "Weighted medical source",
    url: "https://weighted-medical.test/rss",
    articles: [{
      guid: "weighted-term",
      title: "Disease Rarecondition",
      link: "https://weighted-medical.test/rarecondition",
      date: new Date(now).toISOString(),
      ts: now,
      image: "",
      summary: "",
      body: "",
      author: "",
      tags: ["rarecondition"],
      metaTags: [],
      keywords: [],
    }],
  }));
  db.prepare(`
    INSERT INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES ('rarecondition', 'rarecondition', 'general', 0.2, 'test', '', '[]', '[]', ?)
  `).run(new Date(now).toISOString());

  assert.equal(must(await rankMedicalArticles(db, [], now)).length, 0);
  db.prepare("UPDATE medical_terms SET weight = 0.8 WHERE normalized_term = 'rarecondition'").run();
  const ranked = must(await rankMedicalArticles(db, [], now));
  assert.equal(ranked.length, 1);
  assert.ok((ranked[0]?.scoreBreakdown.relevancy ?? 0) >= 0.3);
  assert.ok((ranked[0]?.scoreBreakdown.relevancy ?? 1) <= 1);
});

test("medical ranking rejects weights that do not total 100 percent", async () => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  db.prepare("UPDATE ranking_weights SET weight = 0.03 WHERE factor = 'userPreference'").run();
  const result = (await rankMedicalArticles(db, []));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error.message, /must sum to 1\.00/);
});

test("medical terms reload from SQLite whenever ranking runs", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  must(await syncSeedFeeds(db, [
    { id: "medical", name: "Medical source", url: "https://medical.test/rss", topic: "medical" },
  ]));
  const now = Date.now();
  assert.equal((await saveRefresh(db, "medical", {
    format: "rss",
    name: "Medical source",
    url: "https://medical.test/rss",
    articles: [{
      guid: "custom-term",
      title: "Rarecondition disease update",
      link: "https://medical.test/custom-term",
      date: new Date(now).toISOString(),
      ts: now,
      image: "",
      summary: "",
      body: "",
      author: "",
      tags: ["rarecondition"],
      metaTags: [],
      keywords: [],
    }],
  })).ok, true);

  t.after(() => {
    db.close();
  });

  const insertTerm = db.prepare(`
    INSERT OR REPLACE INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES (?, ?, 'general', 1.0, 'test', '', '[]', '[]', ?)
  `);
  insertTerm.run("unrelated", "unrelated", new Date(now).toISOString());
  const beforeUpdate = (await rankMedicalArticles(db, [], now));
  assert.equal(beforeUpdate.ok, true);
  if (beforeUpdate.ok) assert.equal(beforeUpdate.value.length, 0);

  db.prepare("DELETE FROM medical_terms").run();
  insertTerm.run("rarecondition", "rarecondition", new Date(now).toISOString());
  const afterUpdate = (await rankMedicalArticles(db, [], now));
  assert.equal(afterUpdate.ok, true);
  if (afterUpdate.ok) {
    assert.equal(afterUpdate.value.length, 1);
    assert.ok((afterUpdate.value[0]?.scoreBreakdown.relevancy ?? 0) >= 0.3);
    assert.ok((afterUpdate.value[0]?.scoreBreakdown.relevancy ?? 1) <= 1);
  }
});
