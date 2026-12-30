import test from "node:test";
import assert from "node:assert/strict";
import { extractArticlePageMetadata, extractMetaTags } from "../src/feed/articleMeta.js";

test("extracts and deduplicates webpage keywords and article tags", () => {
  const html = `<html><head>
    <meta name="keywords" content="Cardiology, heart disease">
    <meta content="heart disease; clinical trial" name="news_keywords">
    <meta property="article:tag" content="Cardiology">
    <meta property="og:title" content="Not a tag">
  </head><body></body></html>`;
  assert.deepEqual(extractMetaTags(html), ["Cardiology", "heart disease", "clinical trial"]);
});

test("ignores meta tags outside the head and unrelated metadata", () => {
  assert.deepEqual(extractMetaTags(
    `<html><head><meta property="og:title" content="Title"></head><body><meta name="keywords" content="ignored"></body></html>`,
  ), []);
});

test("does not treat body metadata as head tags when the document has no head", () => {
  assert.deepEqual(extractMetaTags(`<html><body><meta name="keywords" content="ignored"></body></html>`), []);
});

test("extracts a publisher image and resolves relative image URLs", () => {
  assert.deepEqual(extractArticlePageMetadata(
    `<html><head><meta property="og:image" content="/images/health.jpg"><meta name="keywords" content="health"></head></html>`,
    "https://journal.example/articles/1",
  ), {
    tags: ["health"],
    image: "https://journal.example/images/health.jpg",
  });
});
