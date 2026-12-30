import test from "node:test";
import assert from "node:assert/strict";
import { parseXmlFeed, normalizeNewsItem } from "./index";
import { tokenizeXml } from "./parser/lexer";
import { readFeedTestFixture } from "./feedTestFixtures";

const rss = readFeedTestFixture("rss.xml");

/** Unwraps a successful parse, or fails the test with the parser's error. */
function parsed(xml: string) {
  const r = parseXmlFeed(xml);
  if (!r.success) assert.fail(`${r.error.code}: ${r.error.message}`);
  return r.data;
}

function errorCode(xml: string): string {
  const r = parseXmlFeed(xml);
  assert.equal(r.success, false);
  return r.success ? "" : r.error.code;
}

// ---------- lexer table ----------

test("lexer: tags, text, CDATA; comments and <?xml?> are skipped", () => {
  const r = tokenizeXml(`<?xml version="1.0"?><a x='1'>hi &amp; bye<!-- no --><![CDATA[<raw>]]></a>`);
  assert.deepEqual(r, {
    success: true,
    data: [
      { type: "open", name: "a", attrs: { x: "1" } },
      { type: "text", value: "hi & bye" },
      { type: "cdata", value: "<raw>" },
      { type: "close", name: "a" },
    ],
  });
});

test("lexer: '>' inside a quoted attribute does not end the tag", () => {
  const r = tokenizeXml(`<a title="x > y" t='"'/>`);
  assert.equal(r.success, true);
  if (r.success) assert.deepEqual(r.data[0], { type: "open", name: "a", attrs: { title: "x > y", t: '"' } });
});

test("lexer: input cut off inside CDATA is UNEXPECTED_EOF", () => {
  const r = tokenizeXml("<a><![CDATA[never closed");
  assert.equal(r.success, false);
  if (!r.success) assert.equal(r.error.code, "UNEXPECTED_EOF");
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
  assert.equal(normalizeNewsItem(feed.items[1], feed.format).title, "Two & more");
});

test("parses an Atom entry and its alternate link", () => {
  const feed = parsed(readFeedTestFixture("atom.xml"));
  assert.equal(feed.format, "atom");
  assert.equal(feed.items.length, 1);
  assert.equal(normalizeNewsItem(feed.items[0], feed.format).link, "http://x");
});

test("nested fields keep their children tree", () => {
  const feed = parsed("<rss><channel><item><author><name>Ann</name></author></item></channel></rss>");
  const [author] = feed.items[0];
  assert.equal(author.children[0].name, "name");
  assert.equal(normalizeNewsItem(feed.items[0], feed.format).author, "Ann");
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
  const item = normalizeNewsItem(feed.items[0], feed.format);
  assert.equal(item.title, "x");
  assert.equal(item.link, "");   // known limitation, documented in xmlHelpers.ts
});
