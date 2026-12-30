import test from "node:test";
import assert from "node:assert/strict";
import { nth } from "./must.js";
import { parseFeed, normalize } from "../src/parser.js";
import { tokenize } from "../src/parser/lexer.js";
import { fixture } from "./fixtures.js";

const rss = fixture("rss.xml");

/** Unwraps a successful parse, or fails the test with the parser's error. */
function parsed(xml: string) {
  const r = parseFeed(xml);
  if (!r.ok) assert.fail(`${r.error.code}: ${r.error.message}`);
  return r.value;
}

function errorCode(xml: string): string {
  const r = parseFeed(xml);
  assert.equal(r.ok, false);
  return r.ok ? "" : r.error.code;
}

// ---------- lexer table ----------

test("lexer: tags, text, CDATA; comments and <?xml?> are skipped", () => {
  const r = tokenize(`<?xml version="1.0"?><a x='1'>hi &amp; bye<!-- no --><![CDATA[<raw>]]></a>`);
  assert.deepEqual(r, {
    ok: true,
    value: [
      { type: "open", name: "a", attrs: { x: "1" } },
      { type: "text", value: "hi & bye" },
      { type: "cdata", value: "<raw>" },
      { type: "close", name: "a" },
    ],
  });
});

test("lexer: '>' inside a quoted attribute does not end the tag", () => {
  const r = tokenize(`<a title="x > y" t='"'/>`);
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.value[0], { type: "open", name: "a", attrs: { title: "x > y", t: '"' } });
});

test("lexer: input cut off inside CDATA is UNEXPECTED_EOF", () => {
  const r = tokenize("<a><![CDATA[never closed");
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, "UNEXPECTED_EOF");
});

test("lexer: '<>' is MALFORMED_TAG", () => {
  assert.equal(errorCode("<rss><></rss>"), "MALFORMED_TAG");
});

// ---------- builder table ----------

test("parses RSS items", () => {
  const feed = parsed(rss);
  assert.equal(feed.format, "rss");
  assert.equal(feed.title, "T");
  assert.equal(feed.items.length, 2);
  assert.equal(normalize(nth(feed.items, 1), feed.format).title, "Two & more");
});

test("parses an Atom entry and its alternate link", () => {
  const feed = parsed(fixture("atom.xml"));
  assert.equal(feed.format, "atom");
  assert.equal(feed.items.length, 1);
  assert.equal(normalize(nth(feed.items, 0), feed.format).link, "http://x");
});

test("normalizes feed categories as unique tags", () => {
  const feed = parsed(`<rss><channel><item>
    <title>Health update</title><category>Cardiology</category><category>cardiology</category>
    <category term="Research"/><keywords>heart, prevention</keywords>
  </item></channel></rss>`);
  const article = normalize(nth(feed.items, 0), feed.format);
  assert.deepEqual(article.tags, ["Cardiology", "Research"]);
  assert.deepEqual(article.metaTags, []);
  assert.deepEqual(article.keywords, ["heart", "prevention"]);
});

test("derives a small keyword list when the feed has none", () => {
  const feed = parsed("<rss><channel><item><title>Heart disease treatment</title><description>New heart research and treatment options</description></item></channel></rss>");
  assert.deepEqual(normalize(nth(feed.items, 0), feed.format).keywords, ["heart", "treatment", "disease", "options"]);
});

test("reads image URLs from Media RSS and image enclosures", () => {
  const mediaFeed = parsed(`<rss xmlns:media="urn:media"><channel><item>
    <media:thumbnail url="https://example.test/heart.jpg"/>
  </item></channel></rss>`);
  const enclosureFeed = parsed(`<rss><channel><item>
    <enclosure url="https://example.test/scan.png" type="image/png"/>
  </item></channel></rss>`);
  assert.equal(normalize(nth(mediaFeed.items, 0), mediaFeed.format).image, "https://example.test/heart.jpg");
  assert.equal(normalize(nth(enclosureFeed.items, 0), enclosureFeed.format).image, "https://example.test/scan.png");
});

test("resolves relative article and image URLs against the feed URL", () => {
  const feed = parsed(`<rss xmlns:media="urn:media"><channel><item>
    <link>/articles/heart</link><media:thumbnail url="../images/heart.jpg"/>
  </item></channel></rss>`);
  const article = normalize(nth(feed.items, 0), feed.format, "https://example.test/rss/health.xml");
  assert.equal(article.link, "https://example.test/articles/heart");
  assert.equal(article.image, "https://example.test/images/heart.jpg");
});

test("nested fields keep their children tree", () => {
  const feed = parsed("<rss><channel><item><author><name>Ann</name></author></item></channel></rss>");
  const author = nth(nth(feed.items, 0), 0);
  assert.equal(nth(author.children, 0).name, "name");
  assert.equal(normalize(nth(feed.items, 0), feed.format).author, "Ann");
});

test("rejects an HTML page", () => {
  assert.equal(errorCode("<html><body>hello</body></html>"), "UNSUPPORTED_FORMAT");
});

test("rejects a cut-off feed", () => {
  assert.equal(errorCode("<rss><channel><item><title>x"), "UNCLOSED_TAG");
});

test("rejects plain text and mismatched tags without throwing", () => {
  assert.equal(errorCode("just text"), "TEXT_OUTSIDE_ROOT");
  assert.equal(errorCode(""), "NOT_XML_FEED");
  assert.equal(errorCode("<rss><channel></rss></channel>"), "MISMATCHED_TAG");
});

// The case where a regex in the parser fails: tagTokens only reads quoted attribute values.
test("REGEX FAIL CASE: unquoted href is not read, but nothing crashes", () => {
  const feed = parsed("<feed><entry><title>x</title><link href=http://x/></entry></feed>");
  const item = normalize(nth(feed.items, 0), feed.format);
  assert.equal(item.title, "x");
  assert.equal(item.link, "");   // known limitation, documented in xmlHelpers.ts
});
