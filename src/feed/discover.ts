// Finding a feed's address on an HTML page. URL.parse returns null instead of throwing.

function readAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of tag.matchAll(pattern)) {
    const name = match[1];
    if (name) attributes.set(name.toLocaleLowerCase(), (match[2] ?? match[3] ?? match[4] ?? "").replace(/&amp;/gi, "&"));
  }
  return attributes;
}

/** The absolute http(s) URL `value` points to, relative to `base`; null for anything else. */
export function httpUrl(value: string, base?: string): string | null {
  const url = URL.parse(value, base);
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url.href : null;
}

/** Find RSS/Atom alternate links in an HTML page, even when their attributes are reordered. */
export function findFeedLinks(html: string, base: string): string[] {
  const links: string[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const attributes = readAttributes(tag);
    const rel = (attributes.get("rel") ?? "").toLocaleLowerCase().split(/\s+/);
    const type = (attributes.get("type") ?? "").toLocaleLowerCase().split(";")[0]?.trim() ?? "";
    const looksLikeFeed = !type || /(?:rss|atom)\+xml$/.test(type) || type === "application/xml" || type === "text/xml";
    if (!rel.includes("alternate") || !looksLikeFeed) continue;

    const href = attributes.get("href");
    const url = href ? httpUrl(href, base) : null;
    if (url && !links.includes(url)) links.push(url);
  }
  return links;
}

/** Suggest common feed endpoints after advertised feed links have been tried. */
export function commonFeedLinks(base: string): string[] {
  const names = ["feed", "feed/", "feed.xml", "rss", "rss.xml", "atom.xml", "index.xml"];
  const candidates = new Set<string>();
  for (const name of names) {
    const fromRoot = httpUrl(`/${name}`, base);
    if (fromRoot) candidates.add(fromRoot);
  }
  const directory = httpUrl(".", base);
  if (directory) {
    for (const name of names) {
      const nearby = httpUrl(name, directory);
      if (nearby) candidates.add(nearby);
    }
  }
  return [...candidates];
}

/** Find the first advertised RSS/Atom link for callers that need a single result. */
export function findFeedLink(html: string, base: string): string | null {
  return findFeedLinks(html, base)[0] ?? null;
}
