import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { settings } from "../src/config/settings.js";
import { initSchema } from "../src/db/database.js";
import type { RankableArticle } from "../src/db/articleRepo.js";
import { loadMedicalTermIndex } from "../src/feed/medicalTermIndex.js";
import {
  annotateArticle,
  buildMedicalArticleIndex,
  calculateBm25Score,
  calculateRelevanceScore,
  calculateSourceQuality,
} from "../src/feed/rankingCriteria.js";
import { must } from "./must.js";

test("source-quality criteria recognize journal, institution, news, blog, and unknown sources", () => {
  assert.equal(calculateSourceQuality("core-journal"), settings.ranking.systemPreference.coreJournal);
  assert.equal(calculateSourceQuality(" Journal "), settings.ranking.systemPreference.coreJournal);
  assert.equal(calculateSourceQuality("institution"), settings.ranking.systemPreference.institution);
  assert.equal(calculateSourceQuality("news"), settings.ranking.systemPreference.news);
  assert.equal(calculateSourceQuality("blog"), settings.ranking.systemPreference.blog);
  assert.equal(calculateSourceQuality("unclassified source"), settings.ranking.systemPreference.other);
});

test("medical annotations preserve field term frequencies and BM25 boosts title matches", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  db.prepare(`
    INSERT INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES ('heart failure', 'heart failure', 'disease', 0.9, 'test', '', '[]', '[]', ?)
  `).run(new Date().toISOString());
  const medicalTerms = must(await loadMedicalTermIndex(db));
  const article = (
    id: number,
    title: string,
    body = "",
    tags: string[] = [],
  ): RankableArticle => ({
    id,
    title,
    link: `https://example.test/${id}`,
    image: "",
    summary: "",
    body,
    date: new Date().toISOString(),
    author: "",
    hits: 0,
    tags,
    metaTags: [],
    keywords: [],
    feedName: "Example source",
    publishedAt: Date.now(),
    sourceType: "journal",
  });
  const titleArticle = article(1, "Heart failure heart failure");
  const bodyArticle = article(2, "Research update", "Heart failure");
  const index = buildMedicalArticleIndex([titleArticle, bodyArticle], medicalTerms);
  const annotation = annotateArticle(titleArticle, medicalTerms);

  assert.equal(annotation.frequenciesByTerm.get("heart failure")?.title, 2);
  assert.deepEqual(annotation.positionsByTerm.get("heart failure")?.title.map((position) => position.start), [0, 14]);
  assert.equal(index.postingsByTerm.get("heart failure")?.size, 2);
  assert.ok(calculateBm25Score(1, index, medicalTerms) > calculateBm25Score(2, index, medicalTerms));
});

test("context and evidence are separate diagnostics; off-topic metadata applies a soft penalty", async (t) => {
  const db = new DatabaseSync(":memory:");
  must(await initSchema(db));
  t.after(() => db.close());
  db.prepare(`
    INSERT INTO medical_terms
      (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
    VALUES ('cancer', 'cancer', 'disease', 1, 'test', '', '[]', '[]', ?)
  `).run(new Date().toISOString());
  const medicalTerms = must(await loadMedicalTermIndex(db));
  const article: RankableArticle = {
    id: 1,
    title: "Celebrity cancer treatment update",
    link: "https://example.test/1",
    image: "",
    summary: "Patient outcomes from a randomized controlled trial.",
    body: "",
    date: new Date().toISOString(),
    author: "",
    hits: 0,
    tags: ["Entertainment"],
    metaTags: [],
    keywords: [],
    feedName: "Example source",
    publishedAt: Date.now(),
    sourceType: "news",
  };
  const annotation = annotateArticle(article, medicalTerms);
  assert.ok(annotation.contextScore > 0);
  assert.ok(annotation.evidenceScore > 0);
  assert.ok(annotation.nonMedicalPenalty > 0);
  assert.ok(annotation.nonMedicalPenalty < settings.ranking.nonMedicalTopicPenalty);
  const withPenalty = calculateRelevanceScore(0.8, annotation.contextScore, annotation.evidenceScore, annotation.nonMedicalPenalty);
  const withoutPenalty = calculateRelevanceScore(0.8, annotation.contextScore, annotation.evidenceScore, 0);
  assert.ok(withPenalty < withoutPenalty);
});
