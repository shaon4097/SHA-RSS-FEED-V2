// Opens rss.db, creates / migrates the schema, and syncs the default feeds from feeds.json.

import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { capture, settle } from "../core/capture.js";
import { appError, type AppError } from "../core/errors.js";
import { isRecord, isStringRecord } from "../core/guards.js";
import { err, ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import type { SeedFeed } from "../feed/types.js";
import { syncSeedFeeds } from "./feedRepo.js";
import { type Db, dbRow, dbRows, dbRun } from "./sql.js";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS feeds (
    id TEXT PRIMARY KEY, name TEXT, url TEXT, format TEXT, updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS articles (
    id INTEGER PRIMARY KEY AUTOINCREMENT, feed_id TEXT, guid TEXT,
    title TEXT, link TEXT, image TEXT, summary TEXT, body TEXT,
    date TEXT, ts INTEGER, author TEXT, tags TEXT DEFAULT '[]', meta_tags TEXT DEFAULT '[]',
    meta_tags_checked_at INTEGER, keywords TEXT DEFAULT '[]',
    open_count INTEGER NOT NULL DEFAULT 0,
    UNIQUE (feed_id, guid)
  );
  CREATE TABLE IF NOT EXISTS medical_terms (
    term TEXT PRIMARY KEY,
    normalized_term TEXT NOT NULL UNIQUE,
    category TEXT NOT NULL DEFAULT 'general',
    weight REAL NOT NULL DEFAULT 1.0,
    source_name TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    synonyms TEXT NOT NULL DEFAULT '[]',
    abbreviations TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS medical_terms_normalized_idx ON medical_terms(normalized_term);
  CREATE TABLE IF NOT EXISTS terminology_sync_state (
    source TEXT PRIMARY KEY,
    last_attempt_at TEXT NOT NULL,
    last_success_at TEXT
  );
  CREATE TABLE IF NOT EXISTS terminology_mappings (
    source TEXT NOT NULL,
    normalized_term TEXT NOT NULL,
    code TEXT NOT NULL,
    display TEXT NOT NULL,
    source_url TEXT NOT NULL,
    release TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (source, normalized_term, code)
  );
  CREATE INDEX IF NOT EXISTS terminology_mappings_term_idx ON terminology_mappings(normalized_term);
  CREATE TABLE IF NOT EXISTS terminology_mapping_attempts (
    source TEXT NOT NULL,
    normalized_term TEXT NOT NULL,
    release TEXT NOT NULL,
    attempted_at TEXT NOT NULL,
    PRIMARY KEY (source, normalized_term, release)
  );
  CREATE TABLE IF NOT EXISTS ranking_settings (
    key TEXT PRIMARY KEY,
    value REAL NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ranking_weights (
    factor TEXT PRIMARY KEY,
    weight REAL NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS medical_filter_samples (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    meta_tags TEXT NOT NULL DEFAULT '[]',
    keywords TEXT NOT NULL DEFAULT '[]',
    expected_medical INTEGER NOT NULL CHECK (expected_medical IN (0, 1)),
    predicted_medical INTEGER CHECK (predicted_medical IN (0, 1)),
    score REAL CHECK (score >= 0 AND score <= 1),
    article_id INTEGER,
    split TEXT NOT NULL DEFAULT 'evaluation',
    difficulty TEXT NOT NULL DEFAULT 'medium',
    rationale TEXT NOT NULL DEFAULT '',
    label_source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS medical_filter_samples_split_idx ON medical_filter_samples(split, expected_medical);
  CREATE TABLE IF NOT EXISTS article_term_stats (
    article_id INTEGER PRIMARY KEY,
    title_length INTEGER NOT NULL,
    summary_length INTEGER NOT NULL,
    body_length INTEGER NOT NULL,
    metadata_length INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS article_term_postings (
    article_id INTEGER NOT NULL,
    term TEXT NOT NULL,
    title_count INTEGER NOT NULL,
    summary_count INTEGER NOT NULL,
    body_count INTEGER NOT NULL,
    metadata_count INTEGER NOT NULL,
    title_positions TEXT NOT NULL DEFAULT '[]',
    summary_positions TEXT NOT NULL DEFAULT '[]',
    body_positions TEXT NOT NULL DEFAULT '[]',
    metadata_positions TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (article_id, term)
  );
  CREATE INDEX IF NOT EXISTS article_term_postings_term_idx ON article_term_postings(term);
  CREATE TABLE IF NOT EXISTS article_term_index_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    vocabulary_fingerprint TEXT NOT NULL,
    document_count INTEGER NOT NULL,
    avg_title REAL NOT NULL,
    avg_summary REAL NOT NULL,
    avg_body REAL NOT NULL,
    avg_metadata REAL NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

/** Columns older databases may miss: [table, column, definition]. */
function migrations(): ReadonlyArray<readonly [string, string, string]> {
  const { defaultPriority, defaultTopic, defaultChain } = settings.feeds;
  return [
    ["feeds", "source", "source TEXT DEFAULT 'default'"],
    ["feeds", "priority", `priority INTEGER DEFAULT ${defaultPriority}`],
    ["feeds", "topic", `topic TEXT DEFAULT '${defaultTopic}'`],
    ["feeds", "metadata", "metadata TEXT DEFAULT '{}'"],
    ["feeds", "chain", `chain TEXT DEFAULT '${defaultChain}'`],
    ["articles", "tags", "tags TEXT DEFAULT '[]'"],
    ["articles", "meta_tags", "meta_tags TEXT DEFAULT '[]'"],
    ["articles", "meta_tags_checked_at", "meta_tags_checked_at INTEGER"],
    ["articles", "keywords", "keywords TEXT DEFAULT '[]'"],
    ["articles", "open_count", "open_count INTEGER NOT NULL DEFAULT 0"],
    ["feeds", "discovered_from", "discovered_from TEXT NOT NULL DEFAULT 'registry'"],
    ["feeds", "health_status", "health_status TEXT NOT NULL DEFAULT 'unknown'"],
    ["feeds", "failure_count", "failure_count INTEGER NOT NULL DEFAULT 0"],
    ["feeds", "last_success_at", "last_success_at TEXT"],
    ["feeds", "last_error", "last_error TEXT"],
    ["feeds", "discovered_at", "discovered_at TEXT"],
    ["feeds", "last_discovery_at", "last_discovery_at TEXT"],
    ["medical_filter_samples", "predicted_medical", "predicted_medical INTEGER"],
    ["medical_filter_samples", "score", "score REAL"],
    ["medical_filter_samples", "article_id", "article_id INTEGER"],
  ];
}

/** Creates the tables and adds missing columns. Asks SQLite which columns exist: no try needed. */
export async function initSchema(db: Db): Promise<Result<void, AppError>> {
  const created = await dbRun("create tables", () => db.exec(SCHEMA));
  if (!created.ok) return created;
  for (const [table, column, definition] of migrations()) {
    const columns = await dbRows(db, `columns of ${table}`, `SELECT name FROM pragma_table_info(?)`, [table], { name: "string" });
    if (!columns.ok) return columns;
    if (columns.value.some((row) => row.name === column)) continue;
    const added = await dbRun(`add ${table}.${column}`, () => db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`));
    if (!added.ok) return added;
  }
  return dbRun("create indexes", () => {
    db.exec("CREATE INDEX IF NOT EXISTS articles_ts_idx ON articles(ts)");
    db.exec("CREATE INDEX IF NOT EXISTS articles_feed_ts_idx ON articles(feed_id, ts)");
    db.exec("CREATE INDEX IF NOT EXISTS articles_meta_lookup_idx ON articles(feed_id, meta_tags_checked_at)");
    db.exec(`
      INSERT OR IGNORE INTO ranking_settings
        (key, value, version, updated_at)
      VALUES ('relevance_threshold', 0.30, 1, '1970-01-01T00:00:00.000Z')
    `);
    db.exec(`
      INSERT OR IGNORE INTO ranking_settings
        (key, value, version, updated_at)
      VALUES ('medical_filter_threshold', 0.30, 1, '1970-01-01T00:00:00.000Z')
    `);
    db.exec(`
      INSERT OR IGNORE INTO ranking_weights (factor, weight, version, updated_at) VALUES
        ('relevancy', 0.80, 1, '1970-01-01T00:00:00.000Z'),
        ('novelty', 0.04, 1, '1970-01-01T00:00:00.000Z'),
        ('timeRelevancy', 0.05, 1, '1970-01-01T00:00:00.000Z'),
        ('pageRank', 0.04, 1, '1970-01-01T00:00:00.000Z'),
        ('systemPreference', 0.05, 1, '1970-01-01T00:00:00.000Z'),
        ('userPreference', 0.02, 1, '1970-01-01T00:00:00.000Z')
    `);
  });
}

function isSeedFeed(value: unknown): value is SeedFeed {
  return isRecord(value)
    && typeof value["id"] === "string" && typeof value["name"] === "string" && typeof value["url"] === "string"
    && (value["priority"] === undefined || typeof value["priority"] === "number")
    && (value["topic"] === undefined || typeof value["topic"] === "string")
    && (value["metadata"] === undefined || isStringRecord(value["metadata"]))
    && (value["chain"] === undefined || typeof value["chain"] === "string");
}

/** feeds.json is edited by hand, so it is checked before use. */
export async function readSeedFeeds(file: string): Promise<Result<SeedFeed[], AppError>> {
  const text = await settle("CONFIG_ERROR", "feeds.json could not be read", readFile(file, "utf8"));
  if (!text.ok) return text;
  const data = await capture("CONFIG_ERROR", "feeds.json is not valid JSON", (): unknown => JSON.parse(text.value));
  if (!data.ok) return data;
  if (!Array.isArray(data.value)) return err(appError("CONFIG_ERROR", "feeds.json must be a JSON array."));
  const seeds = data.value.filter(isSeedFeed);
  if (seeds.length !== data.value.length) {
    const bad = data.value.findIndex((entry) => !isSeedFeed(entry));
    return err(appError("CONFIG_ERROR", `feeds.json entry ${bad + 1}: id, name, url must be strings; priority a number; ` +
      "topic and chain strings; metadata an object of strings."));
  }
  return ok(seeds);
}

/** Reads feeds.json and syncs it into the database. Returns how many feeds it holds. */
export async function loadSeedFeeds(db: Db, file: string): Promise<Result<number, AppError>> {
  const seeds = await readSeedFeeds(file);
  if (!seeds.ok) return seeds;
  const synced = await syncSeedFeeds(db, seeds.value);
  return synced.ok ? ok(seeds.value.length) : synced;
}

/** Opens rss.db and bootstraps feeds.json once when the registry is empty. */
export async function openDb(projectDir: string): Promise<Result<Db, AppError>> {
  const opened = await capture("DB_ERROR", "rss.db could not be opened", () => new DatabaseSync(path.join(projectDir, "rss.db")));
  if (!opened.ok) return opened;
  const schema = await initSchema(opened.value);
  if (!schema.ok) return schema;
  const existing = await dbRow(opened.value, "count registered feeds",
    "SELECT COUNT(*) AS count FROM feeds WHERE source = 'default'", [], { count: "number" });
  if (!existing.ok) return existing;
  if (existing.value && existing.value.count === 0) {
    const seeds = await loadSeedFeeds(opened.value, path.join(projectDir, "feeds.json"));
    if (!seeds.ok) {
      const closed = await dbRun("close database after empty registry", () => opened.value.close());
      return closed.ok ? seeds : closed;
    }
  }
  return ok(opened.value);
}
