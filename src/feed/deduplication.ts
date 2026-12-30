interface CrossFeedArticle {
  readonly title: string;
  readonly link: string;
  readonly feedName: string;
}

function stripTrackingParameters(url: URL): void {
  const tracking = /^(?:utm_|fbclid$|gclid$|mc_cid$|mc_eid$|source$|ref$)/i;
  for (const key of [...url.searchParams.keys()]) {
    if (tracking.test(key)) url.searchParams.delete(key);
  }
}

export function canonicalArticleUrl(value: string): string {
  const parsed = URL.parse(value);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return "";
  parsed.hash = "";
  stripTrackingParameters(parsed);
  parsed.hostname = parsed.hostname.toLocaleLowerCase();
  parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  if (parsed.pathname.endsWith("/amp") || parsed.pathname.endsWith("/amp/")) {
    parsed.pathname = parsed.pathname.replace(/\/amp\/?$/, "");
  }
  return parsed.toString();
}

export function normalizedArticleTitle(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function deduplicateCrossFeed<T extends CrossFeedArticle>(articles: readonly T[]): T[] {
  const seenUrls = new Map<string, Set<string>>();
  const seenTitles = new Map<string, Set<string>>();
  const result: T[] = [];

  for (const article of articles) {
    const url = canonicalArticleUrl(article.link);
    const title = normalizedArticleTitle(article.title);
    const urlFeeds = url ? seenUrls.get(url) : undefined;
    const titleFeeds = title ? seenTitles.get(title) : undefined;
    const duplicateUrl = urlFeeds ? !urlFeeds.has(article.feedName) && urlFeeds.size > 0 : false;
    const duplicateTitle = titleFeeds ? !titleFeeds.has(article.feedName) && titleFeeds.size > 0 : false;
    if (duplicateUrl || duplicateTitle) continue;
    if (!url && !title) continue;

    if (url) {
      const feeds = seenUrls.get(url) ?? new Set<string>();
      feeds.add(article.feedName);
      seenUrls.set(url, feeds);
    }
    if (title) {
      const feeds = seenTitles.get(title) ?? new Set<string>();
      feeds.add(article.feedName);
      seenTitles.set(title, feeds);
    }
    result.push(article);
  }
  return result;
}
