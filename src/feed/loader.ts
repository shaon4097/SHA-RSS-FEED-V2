// One download attempt of one URL: fetch -> parse -> normalize -> save.
// No decisions about retries or other URLs: those are the feed machine's (feedMachine.ts).
// Answers a LoadOutcome and never rejects.

import { appError, type AppError } from "../core/errors.js";
import { parseFeed, normalize, type ParseError } from "../parser.js";
import { commonFeedLinks, findFeedLinks, httpUrl } from "./discover.js";
import type { FeedDeps, FeedSource } from "./types.js";

/** What the loader is asked to do. Plain data: it travels inside the machine's context. */
export interface LoadJob {
  readonly feedId: string;
  readonly feedName: string;
  readonly source: FeedSource;
  readonly url: string;
  /** True once the original feed URL has been replaced by a discovered one. */
  readonly discovering: boolean;
}

/** How one attempt ended. `candidates` are other URLs worth trying (from an HTML page, or a 404). */
export type LoadOutcome =
  | { readonly kind: "saved"; readonly count: number; readonly url: string }
  | { readonly kind: "failed"; readonly error: AppError; readonly candidates: readonly string[] };

export async function loadOnce(job: LoadJob, deps: FeedDeps): Promise<LoadOutcome> {
  const body = await deps.fetchText(job.url);
  if (!body.ok) {
    // A pasted feed path may be stale; the website's homepage may advertise the current feed.
    const homepage = body.error.sourceStatus === 404 && !job.discovering ? httpUrl("/", job.url) : null;
    return { kind: "failed", error: body.error, candidates: homepage ? [homepage] : [] };
  }

  const parsed = parseFeed(body.value);
  if (!parsed.ok) {
    const html = isHtmlPage(body.value);
    const candidates = html ? [...findFeedLinks(body.value, job.url), ...commonFeedLinks(job.url)] : [];
    return { kind: "failed", error: explain(parsed.error, html), candidates };
  }

  const feed = parsed.value;
  const saved = await deps.save(job.feedId, {
    format: feed.format,
    name: job.source === "user" && feed.title ? feed.title : job.feedName,
    url: job.url,
    articles: feed.items.map((item) => normalize(item, feed.format, job.url)),
  });
  if (!saved.ok) return { kind: "failed", error: saved.error, candidates: [] };
  return { kind: "saved", count: feed.items.length, url: job.url };
}

/** The body is an HTML document (HTML often fails XML nesting rules before its root tag is judged). */
export function isHtmlPage(body: string): boolean {
  const start = body
    .replace(/^\uFEFF/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^\s*<\?xml[^>]*\?>/i, "")
    .trimStart();
  return /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(start);
}

/** Why the body could not be read as a feed, in one sentence. */
function explain(error: ParseError, html: boolean): AppError {
  if (html) {
    return appError("FEED_NOT_FOUND", "Could not find a readable RSS/Atom feed: the webpage has no working advertised or common feed endpoint.", { status: 422 });
  }
  if (error.code === "UNSUPPORTED_FORMAT") {
    return appError("UNSUPPORTED_FORMAT", "The URL responded, but its content is not an RSS or Atom feed.");
  }
  return appError("INVALID_XML", `The URL responded, but its feed XML is invalid: ${error.message}`);
}
