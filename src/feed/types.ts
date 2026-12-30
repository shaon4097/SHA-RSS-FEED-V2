// Types for feeds and their refresh.

import type { Result } from "../core/result.js";
import type { AppError } from "../core/errors.js";
import type { FeedFormat, NewsItem } from "../parser.js";
import type { FeedSource } from "../api/types.js";

export type { FeedSource };

/** An entry of feeds.json. Lower priority number = refreshed first. */
export interface SeedFeed {
  id: string;
  name: string;
  url: string;
  priority?: number;
  /** Category, e.g. "news" or "health". */
  topic?: string;
  /** Extra facts about the feed, e.g. { "language": "bn" }. */
  metadata?: Record<string, string>;
  /** Name of the processing chain in config/feedPipelineTable.ts. */
  chain?: string;
}

/** A row of the feeds table. */
export interface StoredFeed {
  id: string;
  name: string;
  url: string;
  source: FeedSource;
  format: FeedFormat | null;
  updated_at: string | null;
  priority: number;
  topic: string;
  /** JSON text of SeedFeed.metadata. */
  metadata: string;
  chain: string;
  discovered_from?: string;
  health_status?: "unknown" | "healthy" | "degraded" | "failed";
  failure_count?: number;
  last_success_at?: string | null;
  last_error?: string | null;
  discovered_at?: string | null;
  last_discovery_at?: string | null;
}

/** What a successful refresh writes to the database. */
export interface RefreshData {
  format: FeedFormat;
  name: string;
  url: string;
  articles: NewsItem[];
}

/** Side effects a feed refresh needs. Injected, so tests can pass fakes. Neither may throw or reject. */
export interface FeedDeps {
  fetchText(url: string): Promise<Result<string, AppError>>;
  /** Writes in one transaction. */
  save(feedId: string, data: RefreshData): Promise<Result<void, AppError>>;
}

/** The processing chains a feed may name in feeds.json. */
export type Chain = "full" | "direct";
