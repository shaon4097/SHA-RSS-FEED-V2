// SQL for the articles table. Every function answers a Result (DB_ERROR on failure).

import type { ArticleResponse } from "../api/types.js";
import { sortByHot } from "../api/articleSort.js";
import type { AppError } from "../core/errors.js";
import type { RowOf, Shape } from "../core/guards.js";
import { ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { isMedicalArticle } from "../feed/medicalFilter.js";
import { deduplicateCrossFeed } from "../feed/deduplication.js";
import { loadMedicalTermIndex } from "../feed/medicalTermIndex.js";
import { getMedicalFilterThreshold } from "../feed/relevanceThreshold.js";
import type { RefreshData } from "../feed/types.js";
import { type Db, dbChange, dbRow, dbRows, dbRun, prepareStatement, type Params, stringList, transaction } from "./sql.js";

export type ArticleSort = "date" | "hits" | "hot";

/** Writes all articles and the feed's new metadata in one transaction. On failure nothing is written. */
export function saveRefresh(db: Db, feedId: string, data: RefreshData): Promise<Result<void, AppError>> {
  return transaction(db, "save refresh", () => {
    const insert = prepareStatement(db, `INSERT INTO articles
      (feed_id, guid, title, link, image, summary, body, date, ts, author, tags, meta_tags, keywords)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(feed_id, guid) DO UPDATE SET
        title = excluded.title, link = excluded.link, image = excluded.image,
        summary = excluded.summary, body = excluded.body, date = excluded.date,
        ts = excluded.ts, author = excluded.author, tags = excluded.tags, keywords = excluded.keywords`);
    for (const a of data.articles) {
      insert.run(
        feedId, a.guid, a.title, a.link, a.image, a.summary, a.body, a.date, a.ts, a.author,
        JSON.stringify(a.tags), JSON.stringify(a.metaTags), JSON.stringify(a.keywords),
      );
    }
    prepareStatement(db, "UPDATE feeds SET format = ?, updated_at = ?, name = ?, url = ? WHERE id = ?")
      .run(data.format, new Date().toISOString(), data.name, data.url, feedId);
    // Saved articles may have new text, so drop their stored term index; ranking rebuilds it on demand.
    prepareStatement(db, "DELETE FROM article_term_postings WHERE article_id IN (SELECT id FROM articles WHERE feed_id = ?)")
      .run(feedId);
    prepareStatement(db, "DELETE FROM article_term_stats WHERE article_id IN (SELECT id FROM articles WHERE feed_id = ?)")
      .run(feedId);
  });
}

export async function countArticles(db: Db, feedId: string): Promise<Result<number, AppError>> {
  const row = await dbRow(db, "count articles", "SELECT COUNT(*) AS c FROM articles WHERE feed_id = ?", [feedId], { c: "number" });
  return row.ok ? ok(row.value?.c ?? 0) : row;
}

export interface ClassificationArticle {
  readonly id: number;
  readonly title: string;
  readonly summary: string;
  readonly tags: string[];
  readonly metaTags: string[];
  readonly keywords: string[];
}

export async function getArticleForClassification(db: Db, id: number): Promise<Result<ClassificationArticle | null, AppError>> {
  const row = await dbRow(db, "load article for classification feedback", `
    SELECT id, title, summary,
      CASE WHEN json_valid(tags) THEN tags ELSE '[]' END AS tags,
      CASE WHEN json_valid(meta_tags) THEN meta_tags ELSE '[]' END AS meta_tags,
      CASE WHEN json_valid(keywords) THEN keywords ELSE '[]' END AS keywords
    FROM articles WHERE id = ?`,
  [id], {
    id: "number", title: "string", summary: "string",
    tags: "string", meta_tags: "string", keywords: "string",
  });
  if (!row.ok) return row;
  if (!row.value) return ok(null);
  const value = row.value;
  const decoded = await dbRun("decode article classification data", () => ({
    id: value.id,
    title: value.title,
    summary: value.summary,
    tags: stringList(value.tags),
    metaTags: stringList(value.meta_tags),
    keywords: stringList(value.keywords),
  }));
  return decoded;
}

/** Articles newer than this are shown (settings.server.articleWindowMonths back from today). */
function articleCutoff(): number {
  const date = new Date();
  const day = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() - settings.server.articleWindowMonths);
  const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(day, lastDay));
  return date.getTime();
}

/** The columns every article query selects. JSON lists are checked by SQLite (json_valid). */
const ARTICLE_COLUMNS = `a.id, a.title, a.link, a.image, a.summary, a.body, a.date, a.author, a.open_count AS hits,
  CASE WHEN json_valid(a.tags) THEN a.tags ELSE '[]' END AS tags,
  CASE WHEN json_valid(a.meta_tags) THEN a.meta_tags ELSE '[]' END AS meta_tags,
  CASE WHEN json_valid(a.keywords) THEN a.keywords ELSE '[]' END AS keywords`;

const ARTICLE_ROW = {
  id: "number", title: "string", link: "string", image: "string", summary: "string", body: "string",
  date: "string", author: "string", hits: "number", tags: "string", meta_tags: "string", keywords: "string",
} as const;

/** One article read from the database, with the row it came from (for extra columns). */
interface Read<X extends Shape> {
  readonly article: ArticleResponse;
  readonly row: RowOf<typeof ARTICLE_ROW & X>;
}

/** Reads articles with `extra` columns, decodes tag lists, and optionally filters to medical ones. */
async function readArticles<X extends Shape>(
  db: Db,
  what: string,
  sql: string,
  params: Params,
  extra: X,
  filterMedical = true,
): Promise<Result<Array<Read<X>>, AppError>> {
  const rows = await dbRows(db, what, sql, params, { ...ARTICLE_ROW, ...extra });
  if (!rows.ok) return rows;
  const decoded = await dbRun(`${what} (tags)`, () =>
    rows.value.map((row): Read<X> => ({
      row,
      article: {
        id: row.id, title: row.title, link: row.link, image: row.image, summary: row.summary, body: row.body,
        date: row.date, author: row.author, hits: row.hits,
        tags: stringList(row.tags), metaTags: stringList(row.meta_tags), keywords: stringList(row.keywords),
      },
    })),
  );
  if (!decoded.ok) return decoded;
  if (!filterMedical || decoded.value.length === 0) return ok(decoded.value);
  const filterThreshold = await getMedicalFilterThreshold(db);
  if (!filterThreshold.ok) return filterThreshold;
  const medicalTerms = await loadMedicalTermIndex(db);
  if (!medicalTerms.ok) return medicalTerms;
  return ok(decoded.value.filter((read) =>
    isMedicalArticle(read.article, medicalTerms.value, filterThreshold.value)));
}

function sortArticles<T extends ArticleResponse>(articles: T[], sort: ArticleSort): T[] {
  if (sort !== "hot") return articles;
  return sortByHot(articles);
}

const orderBy = (sort: ArticleSort): string => (sort === "hits" ? "a.open_count DESC, a.ts DESC, a.id DESC" : "a.ts DESC, a.id DESC");

export async function listArticles(db: Db, feedId: string, sort: ArticleSort = "date"): Promise<Result<ArticleResponse[], AppError>> {
  const read = await readArticles(db, "list articles",
    `SELECT ${ARTICLE_COLUMNS} FROM articles a WHERE a.feed_id = ? AND a.ts >= ? ORDER BY ${orderBy(sort)}`,
    [feedId, articleCutoff()], {});
  return read.ok ? ok(sortArticles(read.value.map((each) => each.article), sort)) : read;
}

export async function listArticlesByTag(db: Db, tag: string, sort: ArticleSort = "date"): Promise<Result<ArticleResponse[], AppError>> {
  const read = await readArticles(db, "articles by tag", `
    SELECT ${ARTICLE_COLUMNS} FROM articles a
    WHERE a.ts >= ? AND (
      EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(a.tags) THEN a.tags ELSE '[]' END) WHERE lower(json_each.value) = lower(?))
      OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(a.meta_tags) THEN a.meta_tags ELSE '[]' END) WHERE lower(json_each.value) = lower(?))
      OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(a.keywords) THEN a.keywords ELSE '[]' END) WHERE lower(json_each.value) = lower(?))
    ) ORDER BY ${orderBy(sort)}`, [articleCutoff(), tag, tag, tag], {});
  return read.ok ? ok(sortArticles(read.value.map((each) => each.article), sort)) : read;
}

const RANKABLE_EXTRA = { publishedAt: "number", feedName: "string", sourceType: "string?" } as const;
export type RankableArticle = ArticleResponse & { feedName: string; publishedAt: number; sourceType: string | null };

/** Returns recent articles from feed categories included in the mixed medical ranking. */
export async function listRankableArticles(db: Db, region: string | null = null): Promise<Result<RankableArticle[], AppError>> {
  const read = await readArticles(db, "rankable articles", `
    SELECT ${ARTICLE_COLUMNS}, a.ts AS publishedAt, f.name AS feedName, json_extract(f.metadata, '$.sourceType') AS sourceType
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE lower(f.topic) IN ('medical', 'drug', 'discovery') AND a.ts >= ?
      AND (? IS NULL OR lower(json_extract(f.metadata, '$.country')) = lower(?))
    ORDER BY a.ts DESC, a.id DESC LIMIT ?`,
  [articleCutoff(), region, region, settings.ranking.maxCandidates * 4], RANKABLE_EXTRA, false);
  if (!read.ok) return read;
  const articles = read.value.map(({ article, row }) => ({
    ...article, feedName: row.feedName, publishedAt: row.publishedAt, sourceType: row.sourceType,
  }));
  return ok(deduplicateCrossFeed(articles).slice(0, settings.ranking.maxCandidates));
}

/** Returns medical articles from all eligible feeds, optionally restricted to a publisher country. */
export async function listMixedMedicalArticles(
  db: Db,
  region: string | null,
  sort: ArticleSort,
): Promise<Result<Array<ArticleResponse & { feedName: string }>, AppError>> {
  const read = await readArticles(db, "mixed articles", `
    SELECT ${ARTICLE_COLUMNS}, f.name AS feedName
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE a.ts >= ? AND lower(f.topic) <> 'reference'
      AND (? IS NULL OR lower(json_extract(f.metadata, '$.country')) = lower(?))
    ORDER BY ${orderBy(sort)}`, [articleCutoff(), region, region], { feedName: "string" } as const);
  if (!read.ok) return read;
  const articles = read.value.map(({ article, row }) => ({ ...article, feedName: row.feedName }));
  return ok(sortArticles(deduplicateCrossFeed(articles), sort));
}

export interface ArticleMetaTarget {
  readonly id: number;
  readonly link: string;
}

/** Returns a small batch of articles missing webpage tags or an image. */
export function listArticlesNeedingMetaTags(
  db: Db,
  feedId: string,
  now: number,
  retryAfterMs: number,
  limit: number,
): Promise<Result<ArticleMetaTarget[], AppError>> {
  return dbRows(db, "articles needing metadata", `
    SELECT id, link FROM articles
    WHERE feed_id = ? AND ((tags = '[]' AND meta_tags = '[]') OR image = '')
      AND (meta_tags_checked_at IS NULL OR meta_tags_checked_at <= ?)
      AND link != ''
    ORDER BY ts DESC, id DESC
    LIMIT ?`, [feedId, now - retryAfterMs, limit], { id: "number", link: "string" });
}

/** Stores webpage metadata and the lookup time so empty results are cached too. */
export async function saveArticleMetaTags(
  db: Db,
  id: number,
  tags: readonly string[],
  checkedAt = Date.now(),
  image = "",
): Promise<Result<boolean, AppError>> {
  const changed = await dbChange(db, "save article metadata", `UPDATE articles
     SET meta_tags = CASE WHEN tags = '[]' AND meta_tags = '[]' THEN ? ELSE meta_tags END,
         image = CASE WHEN image = '' THEN ? ELSE image END,
         meta_tags_checked_at = ?
     WHERE id = ? AND (tags = '[]' OR image = '')`, [JSON.stringify(tags), image, checkedAt, id]);
  return changed.ok ? ok(changed.value > 0) : changed;
}

export async function incrementArticleHits(db: Db, id: number): Promise<Result<boolean, AppError>> {
  const changed = await dbChange(db, "count an open", "UPDATE articles SET open_count = open_count + 1 WHERE id = ?", [id]);
  return changed.ok ? ok(changed.value > 0) : changed;
}
