// Guarantee 1, Nothing throws: every failure comes back as a Result<_, AppError>.
// The code has no try/catch/throw at all (eslint enforces it); these tests attack the boundaries.

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { capture } from "../../src/core/capture.js";
import { listFeeds } from "../../src/db/feedRepo.js";
import { publicGet } from "../../src/feed/publicGet.js";
import { parseFeed } from "../../src/parser.js";
import { always, fake, feed, refresherFor, withClock } from "./helpers.js";

test("capture() turns any throw from platform code into an AppError, and never rejects", async () => {
  const fromJson = await capture("BAD_REQUEST", "JSON", (): unknown => JSON.parse("{broken"));
  assert.equal(!fromJson.ok && fromJson.error.code, "BAD_REQUEST");
  const fromString = await capture("INTERNAL_ERROR", "odd", () => Promise.reject(new Error("a string-like reason")));
  assert.equal(!fromString.ok && fromString.error.message, "odd: a string-like reason");
});

test("a database that cannot answer gives DB_ERROR, not an exception", async () => {
  const db = new DatabaseSync(":memory:");
  db.close();
  const feeds = await listFeeds(db);
  assert.equal(!feeds.ok && feeds.error.code, "DB_ERROR");
});

test("bad URLs are refused as INVALID_URL before any network work", async () => {
  const options = { userAgent: "t", accept: "*/*", timeoutMs: 100, maxBytes: 100, maxRedirects: 0, gzip: false };
  for (const url of ["not a url", "ftp://x/feed", "http://user:pw@x/feed"]) {
    const result = await publicGet(url, options);
    assert.equal(!result.ok && result.error.code, "INVALID_URL", url);
  }
});

test("hostile XML never escapes as an exception", () => {
  for (const xml of ["", "<", "<<<>>>", "<rss>".repeat(5000), "<rss><channel><item>", "\u0000\uFFFF"]) {
    assert.equal(typeof parseFeed(xml).ok, "boolean");
  }
});

test("a download function that throws (a bug in a dependency) ends the refresh with an error, not a crash", async () => {
  const broken = fake(always(""));
  const throwing = { ...broken, deps: { ...broken.deps, fetchText: (): Promise<never> => Promise.reject(new TypeError("boom")) } };
  const { refresher, clock } = refresherFor(throwing, [feed()]);
  const result = await withClock(clock, refresher.refresh("f1"));
  assert.equal(!result.ok && result.error.code, "INTERNAL_ERROR");
});
