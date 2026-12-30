import { existsSync } from "node:fs";
import * as path from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { capture } from "../src/core/capture.js";
import { transaction } from "../src/db/sql.js";
import { generateMedicalTermsJson } from "../src/feed/medicalTermsJson.js";

const projectDir = process.cwd();
const datasetDir = process.env["MEDICAL_DATASET_DIR"]
  ? path.resolve(process.env["MEDICAL_DATASET_DIR"])
  : path.resolve(projectDir, "..", "..", "Dataset");
const sourceDb = path.join(datasetDir, "medical_terms.db");
const appDb = path.join(projectDir, "rss.db");

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function unique(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  return values
    .map(text)
    .filter((value) => {
      const key = value.toLocaleLowerCase();
      if (!value || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function splitMultiValue(value: unknown): string[] {
  const raw = text(value);
  if (!raw) return [];
  return raw
    .replace(/^\s*\[|\]\s*$/g, "")
    .split(/[;,|]/)
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

async function closeDb(db: DatabaseSync, label: string): Promise<void> {
  const closed = await capture("DB_ERROR", `Could not close ${label}`, () => db.close());
  if (!closed.ok) console.error(closed.error.message);
}

async function main(): Promise<void> {
  if (!existsSync(sourceDb)) {
    console.error(`Medical dataset database not found: ${sourceDb}`);
    process.exitCode = 1;
    return;
  }

  const openedSource = await capture("DB_ERROR", "Could not open the medical dataset", () =>
    new DatabaseSync(sourceDb, { readOnly: true }));
  if (!openedSource.ok) {
    console.error(openedSource.error.message);
    process.exitCode = 1;
    return;
  }
  const source = openedSource.value;

  const openedApp = await capture("DB_ERROR", "Could not open the RSS app database", () =>
    new DatabaseSync(appDb));
  if (!openedApp.ok) {
    console.error(openedApp.error.message);
    process.exitCode = 1;
    await closeDb(source, "the medical dataset");
    return;
  }
  const app = openedApp.value;

  const schema = await capture("DB_ERROR", "Could not initialize the RSS app database", () => app.exec(`
    CREATE TABLE IF NOT EXISTS feeds (
      id TEXT PRIMARY KEY, name TEXT, url TEXT, format TEXT, updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT, feed_id TEXT, guid TEXT,
      title TEXT, link TEXT, image TEXT, summary TEXT, body TEXT,
      date TEXT, ts INTEGER, author TEXT, tags TEXT DEFAULT '[]',
      meta_tags TEXT DEFAULT '[]', meta_tags_checked_at INTEGER,
      keywords TEXT DEFAULT '[]', open_count INTEGER NOT NULL DEFAULT 0,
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
  `));
  if (!schema.ok) {
    console.error(schema.error.message);
    process.exitCode = 1;
    await closeDb(source, "the medical dataset");
    await closeDb(app, "the RSS app database");
    return;
  }

  const migrations: ReadonlyArray<readonly [string, string, string]> = [
    ["feeds", "source", "source TEXT DEFAULT 'default'"],
    ["feeds", "priority", "priority INTEGER DEFAULT 100"],
    ["feeds", "topic", "topic TEXT DEFAULT 'general'"],
    ["feeds", "metadata", "metadata TEXT DEFAULT '{}'"],
    ["feeds", "chain", "chain TEXT DEFAULT 'full'"],
  ];
  for (const [table, column, definition] of migrations) {
    const columns = await capture("DB_ERROR", `Could not inspect ${table}`, () =>
      app.prepare("SELECT name FROM pragma_table_info(?)").all(table));
    if (!columns.ok) {
      console.error(columns.error.message);
      process.exitCode = 1;
      await closeDb(source, "the medical dataset");
      await closeDb(app, "the RSS app database");
      return;
    }
    if (columns.value.some((row) => row["name"] === column)) continue;
    const migrated = await capture("DB_ERROR", `Could not add ${table}.${column}`, () =>
      app.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`));
    if (!migrated.ok) {
      console.error(migrated.error.message);
      process.exitCode = 1;
      await closeDb(source, "the medical dataset");
      await closeDb(app, "the RSS app database");
      return;
    }
  }

  const selectedRows = await capture("DB_ERROR", "Could not read medical terms", () =>
    source.prepare(`
      SELECT id, term, normalized_term, mesh_category_code, mesh_category,
             domain, subdomain, definition, meaning_bn, clinical_context,
             synonyms, abbreviations, rarity, tree_path, source_url, source_name
      FROM terms
      ORDER BY id
    `).all());
  if (!selectedRows.ok) {
    console.error(selectedRows.error.message);
    process.exitCode = 1;
    await closeDb(source, "the medical dataset");
    await closeDb(app, "the RSS app database");
    return;
  }
  const rows: ReadonlyArray<Record<string, SQLOutputValue>> = selectedRows.value;

  const imported = await transaction(app, "import medical terms", () => {
    const insertTerm = app.prepare(`
      INSERT INTO medical_terms
        (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
      VALUES (?, ?, ?, 1.0, ?, ?, ?, ?, ?)
      ON CONFLICT(normalized_term) DO UPDATE SET
        term = excluded.term,
        category = excluded.category,
        source_name = excluded.source_name,
        source_url = excluded.source_url,
        synonyms = excluded.synonyms,
        abbreviations = excluded.abbreviations,
        updated_at = excluded.updated_at
    `);
    const updatedAt = new Date().toISOString();
    for (const row of rows) {
      const primary = text(row["term"]) || text(row["normalized_term"]);
      const normalized = text(row["normalized_term"]).toLocaleLowerCase() || primary.toLocaleLowerCase();
      if (!primary || !normalized) continue;
      const synonyms = splitMultiValue(row["synonyms"]);
      const abbreviations = splitMultiValue(row["abbreviations"]);
      insertTerm.run(
        primary,
        normalized,
        text(row["mesh_category"]) || "general",
        text(row["source_name"]) || "U.S. National Library of Medicine MeSH",
        text(row["source_url"]) || "https://meshb.nlm.nih.gov/",
        JSON.stringify(synonyms),
        JSON.stringify(abbreviations),
        updatedAt,
      );
      for (const synonym of [...synonyms, ...abbreviations]) {
        const normalizedSynonym = synonym.normalize("NFKC").trim().toLocaleLowerCase();
        if (!normalizedSynonym) continue;
        insertTerm.run(
          synonym,
          normalizedSynonym,
          text(row["mesh_category"]) || "general",
          text(row["source_name"]) || "U.S. National Library of Medicine MeSH",
          text(row["source_url"]) || "https://meshb.nlm.nih.gov/",
          "[]",
          "[]",
          updatedAt,
        );
      }
    }

    app.prepare(`
      INSERT INTO feeds
        (id, name, url, source, priority, topic, metadata, chain, format, updated_at)
      VALUES (?, ?, ?, 'default', ?, 'reference', ?, 'direct', 'rss', ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        url = excluded.url,
        source = excluded.source,
        priority = excluded.priority,
        topic = excluded.topic,
        metadata = excluded.metadata,
        chain = excluded.chain,
        format = excluded.format,
        updated_at = excluded.updated_at
    `).run(
      "medical-terms-dataset",
      "Medical Terms Dataset",
      "local://Dataset/medical_terms.db",
      100,
      JSON.stringify({ country: "International", publisher: "U.S. National Library of Medicine", sourceType: "core-journal" }),
      new Date().toISOString(),
    );

    app.prepare("DELETE FROM articles WHERE feed_id = ?").run("medical-terms-dataset");
    const insert = app.prepare(`
      INSERT INTO articles
        (feed_id, guid, title, link, image, summary, body, date, ts, author, tags, meta_tags, keywords)
      VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, '[]', ?)
    `);

    const timestampMs = Date.now();
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      if (!row) continue;
      const title = text(row["term"]) || text(row["normalized_term"]);
      if (!title) continue;

      const category = text(row["mesh_category"]);
      const subdomain = text(row["subdomain"]);
      const domain = text(row["domain"]);
      const meaning = text(row["meaning_bn"]);
      const definition = text(row["definition"]);
      const context = text(row["clinical_context"]);
      const summary = [category, domain, subdomain].filter(Boolean).join(" | ").slice(0, 160);
      const treePath = text(row["tree_path"]);
      const body = [
        meaning ? `Bengali: ${meaning}` : "",
        definition ? `Definition: ${definition}` : "",
        context ? `Clinical context: ${context}` : "",
        treePath ? `MeSH tree: ${treePath}` : "",
      ].filter(Boolean).join("\n");
      const tags = unique([category, domain, subdomain, row["rarity"]]);
      const keywords = unique([
        title,
        row["normalized_term"],
        row["mesh_category_code"],
        ...splitMultiValue(row["synonyms"]),
        ...splitMultiValue(row["abbreviations"]),
      ]);
      const ts = timestampMs - index * 60_000;

      insert.run(
        "medical-terms-dataset",
        text(row["id"]) || `term-${index}`,
        title,
        text(row["source_url"]) || "https://meshb.nlm.nih.gov/",
        summary,
        body,
        new Date(ts).toISOString(),
        ts,
        text(row["source_name"]) || "U.S. National Library of Medicine MeSH",
        JSON.stringify(tags),
        JSON.stringify(keywords),
      );
    }
  });
  if (!imported.ok) {
    console.error(imported.error.message);
    process.exitCode = 1;
    await closeDb(source, "the medical dataset");
    await closeDb(app, "the RSS app database");
    return;
  }

  const exported = await generateMedicalTermsJson(app, path.join(projectDir, "medical-terms.json"));
  if (!exported.ok) {
    console.error(exported.error.message);
    process.exitCode = 1;
  }
  await closeDb(source, "the medical dataset");
  await closeDb(app, "the RSS app database");
  console.log(`Imported ${rows.length} medical terms into feed "medical-terms-dataset".`);
}

void capture("INTERNAL_ERROR", "Medical dataset import failed", main).then((result) => {
  if (!result.ok) {
    console.error(result.error.message);
    process.exitCode = 1;
  }
});
