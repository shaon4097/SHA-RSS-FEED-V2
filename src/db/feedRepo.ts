// SQL for the feeds table. Every function answers a Result (DB_ERROR on failure).

import type { FeedListItem, FeedSource } from "../api/types.js";
import type { AppError } from "../core/errors.js";
import { isStringRecord } from "../core/guards.js";
import { ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import type { FeedFormat } from "../parser/types.js";
import type { SeedFeed, StoredFeed } from "../feed/types.js";
import { type Db, dbChange, dbRow, dbRows, dbRun, prepareStatement, transaction } from "./sql.js";

const { defaultPriority, defaultTopic, defaultChain } = settings.feeds;

/** feeds.json is the source of truth for default feeds: upsert them, drop removed ones. One transaction. */
export function syncSeedFeeds(db: Db, seeds: readonly SeedFeed[]): Promise<Result<void, AppError>> {
  return transaction(db, "sync feeds.json", () => {
    const upsert = prepareStatement(db,
      "INSERT INTO feeds (id, name, url, priority, topic, metadata, chain) VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET name = excluded.name, url = excluded.url, priority = excluded.priority, " +
        "topic = excluded.topic, metadata = excluded.metadata, chain = excluded.chain",
    );
    for (const feed of seeds) {
      upsert.run(
        feed.id, feed.name, feed.url,
        feed.priority ?? defaultPriority,
        feed.topic ?? defaultTopic,
        JSON.stringify(feed.metadata ?? {}),
        feed.chain ?? defaultChain,
      );
    }
    if (seeds.length > 0) {
      prepareStatement(db, `DELETE FROM feeds WHERE source = 'default' AND id NOT IN (${seeds.map(() => "?").join(",")})`)
        .run(...seeds.map((feed) => feed.id));
    } else {
      db.exec("DELETE FROM feeds WHERE source = 'default'");
    }
    db.exec("DELETE FROM articles WHERE feed_id NOT IN (SELECT id FROM feeds)");
  });
}

const FEED_ROW = {
  id: "string", name: "string", url: "string", source: "string", format: "string?", updated_at: "string?",
  priority: "number", topic: "string", metadata: "string", chain: "string",
  discovered_from: "string", health_status: "string", failure_count: "number",
  last_success_at: "string?", last_error: "string?", discovered_at: "string?",
  last_discovery_at: "string?",
} as const;

const FORMATS: readonly FeedFormat[] = ["rss", "atom", "rss1"];
const asFormat = (value: string | null): FeedFormat | null => FORMATS.find((format) => format === value) ?? null;
const asSource = (value: string): FeedSource => (value === "user" ? "user" : "default");

export async function getFeed(db: Db, id: string): Promise<Result<StoredFeed | null, AppError>> {
  const row = await dbRow(db, "read feed", "SELECT * FROM feeds WHERE id = ?", [id], FEED_ROW);
  if (!row.ok) return row;
  if (row.value === null) return ok(null);
  const feed = row.value;
  const healthStatus = feed.health_status === "healthy" || feed.health_status === "degraded" || feed.health_status === "failed"
    ? feed.health_status : "unknown";
  return ok({
    ...feed,
    source: asSource(feed.source),
    format: asFormat(feed.format),
    health_status: healthStatus,
  });
}

export async function recordFeedSuccess(db: Db, id: string, now = new Date().toISOString()): Promise<Result<void, AppError>> {
  const changed = await dbChange(db, "record feed success", `
    UPDATE feeds SET health_status = 'healthy', failure_count = 0,
      last_success_at = ?, last_error = NULL
    WHERE id = ?`,
  [now, id]);
  return changed.ok ? ok(undefined) : changed;
}

export async function recordFeedFailure(db: Db, id: string, error: string):
  Promise<Result<void, AppError>> {
  const changed = await dbChange(db, "record feed failure", `
    UPDATE feeds SET health_status = CASE WHEN failure_count >= 1 THEN 'failed' ELSE 'degraded' END,
      failure_count = failure_count + 1, last_error = ?
    WHERE id = ?`,
  [error.slice(0, 500), id]);
  return changed.ok ? ok(undefined) : changed;
}

export interface FeedDiscoveryTarget {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly topic: string;
}

export async function listFeedDiscoveryTargets(db: Db, limit: number): Promise<Result<FeedDiscoveryTarget[], AppError>> {
  return dbRows(db, "list feed discovery targets", `
    SELECT id, name, url, topic FROM feeds
    WHERE url GLOB 'http*'
      AND lower(topic) <> 'reference'
      AND (last_discovery_at IS NULL OR last_discovery_at <= ?)
    ORDER BY last_discovery_at IS NOT NULL, last_discovery_at, rowid
    LIMIT ?`,
  [new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(), limit],
  { id: "string", name: "string", url: "string", topic: "string" });
}

export async function markFeedDiscoveredAt(db: Db, id: string, now = new Date().toISOString()): Promise<Result<void, AppError>> {
  const changed = await dbChange(db, "mark feed discovery check", "UPDATE feeds SET last_discovery_at = ? WHERE id = ?", [now, id]);
  return changed.ok ? ok(undefined) : changed;
}

export async function insertDiscoveredFeed(
  db: Db,
  id: string,
  name: string,
  url: string,
  sourceId: string,
  origin: string,
): Promise<Result<boolean, AppError>> {
  const now = new Date().toISOString();
  const inserted = await dbChange(db, "register discovered feed", `
    INSERT INTO feeds
      (id, name, url, source, priority, topic, metadata, chain, discovered_from, discovered_at, last_discovery_at, health_status)
    SELECT ?, ?, ?, 'default', priority + 50, topic, metadata, chain, ?, ?, ?, 'unknown'
    FROM feeds source
    WHERE source.id = ?
      AND NOT EXISTS (SELECT 1 FROM feeds existing WHERE existing.url = ?)
  `, [id, name, url, origin, now, now, sourceId, url]);
  return inserted.ok ? ok(inserted.value > 0) : inserted;
}

export async function findFeedId(db: Db, id: string, url: string): Promise<Result<string | null, AppError>> {
  const row = await dbRow(db, "find feed", "SELECT id FROM feeds WHERE id = ? OR url = ?", [id, url], { id: "string" });
  return row.ok ? ok(row.value?.id ?? null) : row;
}

export async function insertUserFeed(db: Db, id: string, name: string, url: string): Promise<Result<void, AppError>> {
  const inserted = await dbChange(db, "add feed", "INSERT INTO feeds (id, name, url, source) VALUES (?, ?, ?, 'user')", [id, name, url]);
  return inserted.ok ? ok(undefined) : inserted;
}

export async function feedSource(db: Db, id: string): Promise<Result<FeedSource | null, AppError>> {
  const feed = await getFeed(db, id);
  return feed.ok ? ok(feed.value?.source ?? null) : feed;
}

/** Deletes a feed and its articles together. */
export function deleteFeed(db: Db, id: string): Promise<Result<void, AppError>> {
  return transaction(db, "delete feed", () => {
    prepareStatement(db, "DELETE FROM articles WHERE feed_id = ?").run(id);
    prepareStatement(db, "DELETE FROM feeds WHERE id = ?").run(id);
  });
}

const FEED_LIST_ROW = {
  id: "string", name: "string", format: "string?", updated_at: "string?", source: "string", topic: "string",
  metadata: "string", count: "number",
} as const;

/** Sidebar list: default feeds first, in insertion order. */
export async function listFeeds(db: Db): Promise<Result<FeedListItem[], AppError>> {
  // json_valid(): SQLite hands back '{}' for unreadable metadata, so JSON.parse below cannot fail.
  const rows = await dbRows(db, "list feeds", `
    SELECT f.id, f.name, f.format, f.updated_at, f.source, f.topic,
           CASE WHEN json_valid(f.metadata) THEN f.metadata ELSE '{}' END AS metadata,
           (SELECT COUNT(*) FROM articles a WHERE a.feed_id = f.id) AS count
    FROM feeds f ORDER BY f.source = 'user', f.rowid
  `, [], FEED_LIST_ROW);
  if (!rows.ok) return rows;
  const metadata = await dbRun("read feed metadata", () => rows.value.map((row) => metadataOf(row.metadata)));
  if (!metadata.ok) return metadata;
  return ok(rows.value.map((row, index) => ({
    id: row.id, name: row.name, format: asFormat(row.format), updated_at: row.updated_at,
    source: asSource(row.source), topic: row.topic, metadata: metadata.value[index] ?? {}, count: row.count,
  })));
}

function metadataOf(text: string): Record<string, string> {
  const value: unknown = JSON.parse(text);
  return isStringRecord(value) ? value : {};
}

/** Lower priority number is refreshed first. */
export async function feedIdsByPriority(db: Db): Promise<Result<string[], AppError>> {
  const rows = await dbRows(db, "feeds by priority", "SELECT id FROM feeds ORDER BY priority, rowid", [], { id: "string" });
  return rows.ok ? ok(rows.value.map((row) => row.id)) : rows;
}
