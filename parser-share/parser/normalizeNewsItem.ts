// Maps an item of any feed format (RSS, Atom, RSS 1.0) to one NewsItem shape.

import { decode } from "./xmlHelpers";
import type { FeedFormat, NewsItem, XmlNode } from "./types";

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
  const media = item.find((field) => (field.name === "content" || field.name === "thumbnail") && field.attrs.url);
  if (media) return media.attrs.url;

  const enclosure = item.find((field) => field.name === "enclosure" && (field.attrs.type ?? "").startsWith("image"));
  if (enclosure) return enclosure.attrs.url ?? "";

  const html = text(item, "encoded") || text(item, "description") || text(item, "content") || text(item, "summary");
  return html.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1] ?? "";
}

function atomLink(item: XmlNode[]): string {
  const links = item.filter((field) => field.name === "link");
  const alternate = links.find((field) => (field.attrs.rel ?? "alternate") === "alternate") ?? links[0];
  return alternate?.attrs.href ?? "";
}

export function normalizeNewsItem(item: XmlNode[], format: FeedFormat): NewsItem {
  const link = format === "atom" ? atomLink(item) : text(item, "link");
  const title = strip(text(item, "title"));
  const date = text(item, "pubDate") || text(item, "published") || text(item, "updated") || text(item, "date");
  const body = text(item, "encoded") || text(item, "content") || text(item, "description") || text(item, "summary");

  return {
    guid: text(item, "guid") || text(item, "id") || link || title,
    title,
    link,
    date,
    ts: Date.parse(date) || 0,
    image: image(item),
    summary: strip(text(item, "description") || text(item, "summary")).slice(0, 160),
    body: strip(body),
    author: text(item, "creator") || text(item, "name") || text(item, "author"),
  };
}
