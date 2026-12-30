import type { ArticleResponse } from "./types.js";

/** Sorts articles by local opens and recency, preserving the existing hot-score weights. */
export function sortByHot<T extends ArticleResponse>(articles: T[]): T[] {
  const time = (article: ArticleResponse): number => Date.parse(article.date) || 0;
  const maxHits = articles.reduce((max, article) => Math.max(max, article.hits), 0);
  const minTime = articles.reduce((min, article) => Math.min(min, time(article)), Infinity);
  const maxTime = articles.reduce((max, article) => Math.max(max, time(article)), 0);
  const timeRange = maxTime - minTime;
  const score = (article: ArticleResponse): number =>
    0.6 * (maxHits === 0 ? 0 : article.hits / maxHits)
    + 0.4 * (timeRange === 0 ? 1 : (time(article) - minTime) / timeRange);
  return articles.sort((a, b) => score(b) - score(a) || time(b) - time(a));
}
