// Feed downloads: publicGet with the feed settings.

import type { AppError } from "../core/errors.js";
import type { Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { publicGet } from "./publicGet.js";

/** Downloads a feed's text. Never throws, never rejects. */
export function fetchText(url: string): Promise<Result<string, AppError>> {
  return publicGet(url, {
    userAgent: settings.http.userAgent,
    accept: "application/rss+xml, application/xml, text/xml, text/html, */*",
    timeoutMs: settings.http.timeoutMs,
    maxBytes: settings.http.maxFeedBytes,
    maxRedirects: settings.http.maxRedirects,
    gzip: true,
  });
}
