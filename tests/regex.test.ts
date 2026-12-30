// Every regex in the parser and feed layer: a case it handles, and a case where it fails without crashing.
// (isHtmlPage's fail case is in pipeline.test.ts; route matching is covered by running the server.)

import test from "node:test";
import assert from "node:assert/strict";
import { nth } from "./must.js";
import { decode, tagTokens } from "../src/parser/xmlHelpers.js";
import { parseFeed, normalize, type NewsItem } from "../src/parser.js";
import { commonFeedLinks, findFeedLink, findFeedLinks } from "../src/feed/discover.js";

/** Parses one RSS item whose <description> holds `html` (as CDATA) and normalizes it. */
function item(html: string): NewsItem {
  const r = parseFeed(`<rss><channel><item><title>t</title><description><![CDATA[${html}]]></description></item></channel></rss>`);
  if (!r.ok) return assert.fail(r.error.message);
  return normalize(nth(r.value.items, 0), r.value.format);
}

// ---------- decode: &(#x..|#\d+|\w+); ----------

test("decode: named, decimal and hex entities", () => {
  assert.equal(decode("a &amp; b &#39;c&#39; &#x41;"), "a & b 'c' A");
});

test("decode REGEX FAIL: &nbsp; and &#0; are not decoded, left as written", () => {
  assert.equal(decode("a&nbsp;b &#0;"), "a&nbsp;b &#0;");
});

// ---------- tagTokens: ^\S+ (name) and ([\w:.-]+)\s*=\s*("..."|'...') (attributes) ----------

test("tag: namespaced name, quoted attributes, entity in value", () => {
  assert.deepEqual(tagTokens(`media:content url="a.jpg" title='x &amp; y'/`), [
    { type: "open", name: "content", attrs: { url: "a.jpg", title: "x & y" } },
    { type: "close", name: "content" },
  ]);
});

test("tag REGEX FAIL: unquoted attribute value is skipped", () => {
  assert.deepEqual(tagTokens("link href=http://x"), [{ type: "open", name: "link", attrs: {} }]);
});

// ---------- strip: <[^>]*>, <br>, whitespace ----------

test("strip: tags removed, <br> and </p> become paragraph breaks", () => {
  assert.equal(item("<p>Hello <b>world</b></p><p>Two<br>Three</p>").body, "Hello world\n\nTwo\n\nThree");
});

test("strip REGEX FAIL: '>' inside an attribute ends the tag early, leftover text stays", () => {
  assert.equal(item('<a title="x>y">hi</a>').summary, 'y">hi');
});

// ---------- image: <img[^>]+src="..." ----------

test("image: first <img src> in the HTML", () => {
  assert.equal(item('<p><img class="c" src="p.jpg"></p>').image, "p.jpg");
});

test("image REGEX FAIL: '>' in an earlier attribute hides the src", () => {
  assert.equal(item('<img alt="a>b" src="p.jpg">').image, "");
});

// ---------- findFeedLink: <link ...>, rel=alternate, type=rss|atom, href ----------

const BASE = "http://site/news/";

test("feed link: relative href resolved, &amp; decoded", () => {
  const html = `<link rel="alternate" type="application/atom+xml" href="feed?a=1&amp;b=2">`;
  assert.equal(findFeedLink(html, BASE), "http://site/news/feed?a=1&b=2");
});

test("feed link: other <link> tags are ignored", () => {
  assert.equal(findFeedLink(`<link rel="stylesheet" href="s.css">`, BASE), null);
});

test("feed discovery accepts alternate among multiple rel values", () => {
  const html = `<link rel="me alternate" type="application/rss+xml" href="/rss">`;
  assert.equal(findFeedLink(html, BASE), "http://site/rss");
});

test("feed discovery accepts reordered attributes and an omitted MIME type", () => {
  const html = `<link href="../feed?a=1&amp;b=2" rel="alternate" title="RSS">`;
  assert.deepEqual(findFeedLinks(html, BASE), ["http://site/feed?a=1&b=2"]);
});

test("common feed paths include the website root and the current page directory", () => {
  const candidates = commonFeedLinks("https://site.example/news/story");
  assert.ok(candidates.includes("https://site.example/feed.xml"));
  assert.ok(candidates.includes("https://site.example/news/feed.xml"));
});
