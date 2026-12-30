// Maps an item of any feed format (RSS, Atom, RSS 1.0) to one NewsItem shape.

import { decode } from "./xmlHelpers.js";
import type { FeedFormat, NewsItem, XmlNode } from "./types.js";

/** Trimmed text of the first non-empty field with this name. */
function text(item: XmlNode[], name: string): string {
  return (item.find((field) => field.name === name && field.text.trim())?.text ?? "").trim();
}

/** HTML -> plain text with paragraph breaks. */
function strip(html: string): string {
  return decode(html.replace(/<\/(p|div|li)>|<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*/g, "\n\n")
    .trim();
}

function image(item: XmlNode[]): string {
  // Prefer structured media/enclosure URLs; fall back to an image embedded in article HTML.
  const media = item.find((field) => (field.name === "content" || field.name === "thumbnail") && field.attrs["url"]);
  if (media) return media.attrs["url"] ?? "";

  const enclosure = item.find((field) => field.name === "enclosure" && (field.attrs["type"] ?? "").startsWith("image"));
  if (enclosure) return enclosure.attrs["url"] ?? "";

  const html = text(item, "encoded") || text(item, "description") || text(item, "content") || text(item, "summary");
  return html.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1] ?? "";
}

function tags(item: XmlNode[]): string[] {
  // RSS categories and Atom subjects become unique labels, compared case-insensitively.
  const found = item
    .filter((field) => field.name === "category" || field.name === "subject")
    .map((field) => (field.attrs["term"] || field.text).trim())
    .filter(Boolean);
  const unique = new Map<string, string>();
  for (const tag of found) {
    const key = tag.toLocaleLowerCase();
    if (!unique.has(key)) unique.set(key, tag);
  }
  return [...unique.values()];
}

const STOPWORDS = new Set([
  "about", "after", "also", "and", "are", "been", "before", "but", "for", "from",
  "has", "have", "into", "its", "more", "new", "not", "over", "that", "the", "their",
  "this", "through", "was", "were", "what", "when", "where", "which", "with", "you",
  "health", "medical", "study", "research", "researchers", "patient", "patients",
]);

function keywords(item: XmlNode[]): string[] {
  // Prefer publisher keywords; derive a short frequency-based list only when none are supplied.
  const supplied = item
    .filter((field) => field.name === "keyword" || field.name === "keywords")
    .flatMap((field) => field.text.split(/[,;|]/))
    .map((word) => word.trim())
    .filter(Boolean);
  if (supplied.length) return [...new Set(supplied.map((word) => word.toLocaleLowerCase()))].slice(0, 8);

  const corpus = strip(`${text(item, "title")} ${text(item, "description") || text(item, "summary")}`).toLocaleLowerCase();
  const counts = new Map<string, number>();
  for (const word of corpus.match(/[a-z][a-z0-9-]{2,}/g) ?? []) {
    if (!STOPWORDS.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts]
    .sort(([wordA, countA], [wordB, countB]) => countB - countA || wordA.localeCompare(wordB))
    .slice(0, 5)
    .map(([word]) => word);
}

function atomLink(item: XmlNode[]): string {
  // Atom can expose several links; choose the alternate article link where possible.
  const links = item.filter((field) => field.name === "link");
  const alternate = links.find((field) => (field.attrs["rel"] ?? "alternate") === "alternate") ?? links[0];
  return alternate?.attrs["href"] ?? "";
}

function resolveHttpUrl(value: string, baseUrl?: string): string {
  if (!value || !baseUrl) return value;
  // Resolve relative URLs against the feed URL and reject non-web schemes.
  // URL.parse returns null instead of throwing (Node 22+, every current browser).
  const url = URL.parse(value, baseUrl);
  return url && /^https?:$/.test(url.protocol) ? url.href : "";
}

export function normalize(item: XmlNode[], format: FeedFormat, baseUrl?: string): NewsItem {
  // Map format-specific XML fields into the single article shape used by storage and the UI.
  const link = resolveHttpUrl(format === "atom" ? atomLink(item) : text(item, "link"), baseUrl);
  const title = strip(text(item, "title"));
  const date = text(item, "pubDate") || text(item, "published") || text(item, "updated") || text(item, "date");
  const body = text(item, "encoded") || text(item, "content") || text(item, "description") || text(item, "summary");

  return {
    guid: text(item, "guid") || text(item, "id") || link || title,
    title,
    link,
    date,
    ts: Date.parse(date) || 0,
    image: resolveHttpUrl(image(item), baseUrl),
    summary: strip(text(item, "description") || text(item, "summary")).slice(0, 160),
    body: strip(body),
    author: text(item, "creator") || text(item, "name") || text(item, "author"),
    tags: tags(item),
    metaTags: [],
    keywords: keywords(item),
  };
}
