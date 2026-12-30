// The feed refresh, now a Symlab FSM machine per feed (src/feed/feedMachine.ts).
// Fake network + fake database, and a manual clock: retries take no real time.

import test from "node:test";
import assert from "node:assert/strict";
import { manualClock } from "@fhr-den/symlab-fsm";
import { appError, type AppError } from "../src/core/errors.js";
import { err, ok, type Result } from "../src/core/result.js";
import { settings } from "../src/config/settings.js";
import { createRefresher } from "../src/feed/refresher.js";
import type { FeedDeps, RefreshData, StoredFeed } from "../src/feed/types.js";
import { fixture } from "./fixtures.js";

export const FEED: StoredFeed = {
  id: "f1", name: "Feed", url: "http://site/feed", source: "default", format: null, updated_at: null, priority: 1,
  topic: "news", metadata: "{}", chain: "full",
};
const DIRECT: StoredFeed = { ...FEED, chain: "direct" };
const RSS = fixture("rss.xml");
const HTML_WITH_LINK = fixture("html-with-link.html");

type Reply = Result<string, AppError>;

/** Fake HTTP + DB: answers come from `replies` per URL, in order. */
export function fakeDeps(replies: Record<string, Reply[]>, saveFails = false) {
  const fetched: string[] = [];
  const saved: RefreshData[] = [];
  const calls = { fetched, saved };
  const deps: FeedDeps = {
    fetchText: (url) => {
      fetched.push(url);
      return Promise.resolve(replies[url]?.shift() ?? err(appError("HTTP_ERROR", "no fake reply")));
    },
    save: (_id, data) => {
      if (saveFails) return Promise.resolve(err(appError("DB_ERROR", "disk full")));
      saved.push(data);
      return Promise.resolve(ok(undefined));
    },
  };
  return { deps, calls };
}

export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Refreshes `feed`, moving the manual clock on until the refresh has answered. */
export async function refreshWith(feed: StoredFeed | null, deps: FeedDeps) {
  const clock = manualClock();
  const refresher = createRefresher({ ...deps, getFeed: (id) => Promise.resolve(ok(feed && feed.id === id ? feed : null)) }, { scheduler: clock });
  let answer: Result<number, AppError> | undefined;
  const pending = refresher.refresh(feed?.id ?? "missing").then((result) => (answer = result));
  for (let turn = 0; turn < 100 && answer === undefined; turn++) {
    await flush();
    clock.advance(settings.refresh.retryDelayMs);
  }
  return { result: await pending, refresher, clock };
}

const timeout = (): Reply => err(appError("FETCH_TIMEOUT", "timeout", { retryable: true }));
const notFound = (): Reply => err(appError("HTTP_ERROR", "Feed source returned HTTP 404", { sourceStatus: 404 }));

test("Ready -> Downloading -> Ready: the feed is saved", async () => {
  const { deps, calls } = fakeDeps({ [FEED.url]: [ok(RSS)] });
  const { result } = await refreshWith(FEED, deps);
  assert.deepEqual(result, { ok: true, value: 2 });
  assert.equal(calls.saved[0]?.articles.length, 2);
  assert.equal(calls.saved[0]?.url, FEED.url);
});

test("a retryable error waits, then downloads again, then succeeds", async () => {
  const { deps, calls } = fakeDeps({ [FEED.url]: [timeout(), timeout(), ok(RSS)] });
  const { result } = await refreshWith(FEED, deps);
  assert.equal(result.ok, true);
  assert.equal(calls.fetched.length, 3);
});

test("retries stop after 3 attempts", async () => {
  const { deps, calls } = fakeDeps({ [FEED.url]: [timeout(), timeout(), timeout(), ok(RSS)] });
  const { result } = await refreshWith(FEED, deps);
  assert.equal(!result.ok && result.error.code, "FETCH_TIMEOUT");
  assert.equal(calls.fetched.length, 3);
});

test("a non-retryable HTTP error gives up at once", async () => {
  const { deps, calls } = fakeDeps({ [FEED.url]: [err(appError("HTTP_ERROR", "403"))] });
  const { result } = await refreshWith(FEED, deps);
  assert.equal(!result.ok && result.error.code, "HTTP_ERROR");
  assert.equal(calls.fetched.length, 1);
});

test("an HTML page with a feed link: the advertised feed is downloaded instead", async () => {
  const { deps, calls } = fakeDeps({ [FEED.url]: [ok(HTML_WITH_LINK)], "http://site/rss.xml": [ok(RSS)] });
  assert.equal((await refreshWith(FEED, deps)).result.ok, true);
  assert.deepEqual(calls.fetched, [FEED.url, "http://site/rss.xml"]);
  assert.equal(calls.saved[0]?.url, "http://site/rss.xml");
});

test("an HTML homepage tries common feed paths before giving a clear error", async () => {
  const { deps, calls } = fakeDeps({
    [FEED.url]: [ok(fixture("html-no-feed.html"))],
    "http://site/feed/": [notFound()],
    "http://site/feed.xml": [ok(RSS)],
  });
  assert.equal((await refreshWith(FEED, deps)).result.ok, true);
  assert.deepEqual(calls.fetched.slice(0, 3), [FEED.url, "http://site/feed/", "http://site/feed.xml"]);
});

test("an HTML homepage with no working feed gives a one-sentence reason", async () => {
  const { deps } = fakeDeps({ [FEED.url]: [ok(fixture("html-no-feed.html"))] });
  const { result } = await refreshWith(FEED, deps);
  assert.equal(!result.ok && result.error.code, "FEED_NOT_FOUND");
  assert.match(!result.ok ? result.error.message : "", /^Could not find a readable RSS\/Atom feed after trying discovered and common feed URLs: /);
});

test("HTML detection still works when an HTML comment comes before the document", async () => {
  const { deps } = fakeDeps({ [FEED.url]: [ok("<!-- hi --><html><body>x</body></html>")] });
  const { result } = await refreshWith(FEED, deps);
  assert.equal(!result.ok && result.error.code, "FEED_NOT_FOUND");
});

test("a stale feed URL (404) tries the website homepage to discover the current feed", async () => {
  const { deps, calls } = fakeDeps({
    [FEED.url]: [notFound()],
    "http://site/": [ok(HTML_WITH_LINK)],
    "http://site/rss.xml": [ok(RSS)],
  });
  assert.equal((await refreshWith(FEED, deps)).result.ok, true);
  assert.deepEqual(calls.fetched, [FEED.url, "http://site/", "http://site/rss.xml"]);
});

test('chain "direct" never retries: a timeout fails at once', async () => {
  const { deps, calls } = fakeDeps({ [FEED.url]: [timeout(), ok(RSS)] });
  const { result } = await refreshWith(DIRECT, deps);
  assert.equal(!result.ok && result.error.code, "FETCH_TIMEOUT");
  assert.equal(calls.fetched.length, 1);
});

test('chain "direct" never follows an HTML page\'s feed link', async () => {
  const { deps, calls } = fakeDeps({ [FEED.url]: [ok(HTML_WITH_LINK)], "http://site/rss.xml": [ok(RSS)] });
  assert.equal((await refreshWith(DIRECT, deps)).result.ok, false);
  assert.deepEqual(calls.fetched, [FEED.url]);
});

test("an unknown chain name is a CONFIG_ERROR, and nothing is downloaded", async () => {
  const { deps, calls } = fakeDeps({});
  const { result } = await refreshWith({ ...FEED, chain: "nope" }, deps);
  assert.equal(!result.ok && result.error.message, 'Unknown processing chain "nope" in feeds.json.');
  assert.equal(calls.fetched.length, 0);
});

test("broken XML is INVALID_XML and nothing is saved", async () => {
  const { deps, calls } = fakeDeps({ [FEED.url]: [ok("<rss><channel><item>")] });
  const { result } = await refreshWith(FEED, deps);
  assert.equal(!result.ok && result.error.code, "INVALID_XML");
  assert.equal(calls.saved.length, 0);
});

test("an unknown feed is FEED_NOT_FOUND (404), and nothing is downloaded", async () => {
  const { deps, calls } = fakeDeps({});
  const { result } = await refreshWith(null, deps);
  assert.equal(!result.ok && result.error.status, 404);
  assert.equal(calls.fetched.length, 0);
});

test("a database failure ends the refresh with DB_ERROR", async () => {
  const { deps } = fakeDeps({ [FEED.url]: [ok(RSS)] }, true);
  const { result } = await refreshWith(FEED, deps);
  assert.equal(!result.ok && result.error.code, "DB_ERROR");
});
