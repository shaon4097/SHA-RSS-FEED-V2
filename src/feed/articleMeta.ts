import { appError, type AppError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { publicGet } from "./publicGet.js";
import { httpUrl } from "./discover.js";
import { decode } from "../parser/xmlHelpers.js";

function attributes(tag: string): Map<string, string> {
  const result = new Map<string, string>();
  const expression = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of tag.matchAll(expression)) {
    const name = match[1];
    if (name) result.set(name.toLocaleLowerCase(), decode(match[2] ?? match[3] ?? match[4] ?? ""));
  }
  return result;
}

function pageHead(html: string): string {
  const headStart = html.match(/<head\b[^>]*>/i);
  if (!headStart || headStart.index === undefined) return "";
  const contentStart = headStart.index + headStart[0].length;
  const closingHead = html.slice(contentStart).search(/<\/head\s*>/i);
  return html.slice(
    contentStart,
    closingHead < 0 ? contentStart + settings.articleMeta.maxBytes : contentStart + closingHead,
  );
}

export interface ArticlePageMetadata {
  tags: string[];
  image: string;
}

export function extractArticlePageMetadata(html: string, pageUrl: string): ArticlePageMetadata {
  const head = pageHead(html);
  const tags = new Map<string, string>();
  let image = "";

  for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    const key = (attrs.get("name") ?? attrs.get("property") ?? "").toLocaleLowerCase();
    const content = attrs.get("content")?.trim() ?? "";
    if (!image && content && ["og:image", "og:image:secure_url", "twitter:image", "twitter:image:src"].includes(key)) {
      // An invalid publisher image URL is simply skipped (httpUrl answers null).
      image = httpUrl(content, pageUrl) ?? "";
    }
    if (content && ["keywords", "news_keywords", "parsely-tags", "article:tag"].includes(key)) {
      const values = key === "article:tag" ? [content] : content.split(/[,;|]/);
      for (const value of values) {
        const tag = value.trim().slice(0, settings.articleMeta.maxTagLength);
        const normalized = tag.toLocaleLowerCase();
        if (tag && !tags.has(normalized)) tags.set(normalized, tag);
        if (tags.size >= settings.articleMeta.maxTagsPerArticle) break;
      }
    }
  }
  return { tags: [...tags.values()], image };
}

export function extractMetaTags(html: string): string[] {
  return extractArticlePageMetadata(html, "https://example.com/").tags;
}

/** Fetches a bounded public HTML page without following redirects, then extracts head metadata. Never rejects. */
export async function fetchArticlePageMetadata(url: string): Promise<Result<ArticlePageMetadata, AppError>> {
  if (url.length > 2048) return err(appError("INVALID_URL", "Invalid article URL for metadata lookup."));
  const page = await publicGet(url, {
    userAgent: settings.http.userAgent,
    accept: "text/html,application/xhtml+xml",
    timeoutMs: settings.articleMeta.timeoutMs,
    maxBytes: settings.articleMeta.maxBytes,
    maxRedirects: 0,
    gzip: false,
    refuse: (res) =>
      /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(res.headers["content-type"] ?? "")
        ? null
        : appError("HTTP_ERROR", "Article page did not return HTML.", { retryable: true }),
    enough: (text) => /<\/head\s*>/i.test(text),
  });
  return page.ok ? ok(extractArticlePageMetadata(page.value, url)) : page;
}

export async function fetchArticleMetaTags(url: string): Promise<Result<string[], AppError>> {
  const result = await fetchArticlePageMetadata(url);
  return result.ok ? ok(result.value.tags) : result;
}
