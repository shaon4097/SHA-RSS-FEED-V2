// SQL for the persistent article medical-term index. The index covers the whole stored medical
// corpus, so BM25 statistics (document count, average field lengths, document frequency) do not
// depend on the capped candidate set of one request. Every function answers a Result.

import { appError, type AppError } from "../core/errors.js";
import { isRecord, type Shape } from "../core/guards.js";
import { err, ok, type Result } from "../core/result.js";
import type { MedicalTermIndex } from "../feed/medicalTermIndex.js";
import { normalizeMedicalText } from "../feed/phraseMatcher.js";
import {
  annotateArticle,
  scoreArticleSignals,
  type ArticleAnnotation,
  type MedicalArticleIndex,
  type MedicalField,
  type MedicalTermPosting,
  type TermFrequencies,
  type TermPositions,
} from "../feed/rankingCriteria.js";
import type { RankableArticle } from "./articleRepo.js";
import { type Db, dbRows, dbRun, prepareStatement, stringList, transaction } from "./sql.js";

/** Feed topics whose stored articles form the BM25 corpus. */
const CORPUS_WHERE = "lower(f.topic) IN ('medical', 'drug', 'discovery')";

export interface CorpusIndexState {
  readonly documentCount: number;
  readonly averageFieldLengths: Readonly<Record<MedicalField, number>>;
}

interface StoredPosition {
  readonly start: number;
  readonly end: number;
  readonly alias: string;
}

function isStoredPosition(value: unknown): value is StoredPosition {
  return isRecord(value)
    && typeof value["start"] === "number"
    && typeof value["end"] === "number"
    && typeof value["alias"] === "string";
}

function decodePositions(text: string): StoredPosition[] {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) ? parsed.filter(isStoredPosition) : [];
}

function emptyPositions(): TermPositions {
  return { title: [], summary: [], body: [], metadata: [] };
}

/** A stable short fingerprint of the vocabulary that the stored postings were built from. */
export function vocabularyFingerprint(index: MedicalTermIndex): string {
  let hash = 0x811c9dc5;
  for (const concept of index.conceptByCanonical.values()) {
    const parts = [
      concept.canonicalTerm,
      concept.category,
      concept.weight.toFixed(4),
      ...concept.synonyms,
      ...concept.abbreviations,
    ];
    for (const part of parts) {
      for (let position = 0; position < part.length; position++) {
        hash ^= part.charCodeAt(position);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      hash ^= 0x1f;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  }
  return `${index.conceptByCanonical.size}:${hash.toString(16)}`;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const parts: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    parts.push(items.slice(start, start + size));
  }
  return parts;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/** Bring the stored index in line with the articles and vocabulary, then return its corpus statistics. */
export async function syncArticleTermIndex(
  db: Db,
  medicalTerms: MedicalTermIndex,
): Promise<Result<CorpusIndexState, AppError>> {
  const fingerprint = vocabularyFingerprint(medicalTerms);
  const stateRows = await dbRows(db, "load article term index state", `
    SELECT vocabulary_fingerprint, document_count, avg_title, avg_summary, avg_body, avg_metadata
    FROM article_term_index_state WHERE id = 1`, [], {
    vocabulary_fingerprint: "string", document_count: "number",
    avg_title: "number", avg_summary: "number", avg_body: "number", avg_metadata: "number",
  });
  if (!stateRows.ok) return stateRows;
  const state = stateRows.value[0] ?? null;

  if (state && state.vocabulary_fingerprint !== fingerprint) {
    const cleared = await transaction(db, "clear stale article term index", () => {
      db.exec("DELETE FROM article_term_postings");
      db.exec("DELETE FROM article_term_stats");
      db.exec("DELETE FROM article_term_index_state");
    });
    if (!cleared.ok) return cleared;
  }

  const pruned = await dbRun("prune article term index", () => {
    db.exec(`DELETE FROM article_term_postings
      WHERE article_id NOT IN (SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE ${CORPUS_WHERE})`);
    db.exec(`DELETE FROM article_term_stats
      WHERE article_id NOT IN (SELECT a.id FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE ${CORPUS_WHERE})`);
  });
  if (!pruned.ok) return pruned;

  const missing = await dbRows(db, "load unindexed articles", `
    SELECT a.id, a.title, a.link, a.image, a.summary, a.body, a.date, a.author, a.open_count AS hits,
      CASE WHEN json_valid(a.tags) THEN a.tags ELSE '[]' END AS tags,
      CASE WHEN json_valid(a.meta_tags) THEN a.meta_tags ELSE '[]' END AS meta_tags,
      CASE WHEN json_valid(a.keywords) THEN a.keywords ELSE '[]' END AS keywords,
      a.ts AS publishedAt, f.name AS feedName, json_extract(f.metadata, '$.sourceType') AS sourceType
    FROM articles a JOIN feeds f ON f.id = a.feed_id
    WHERE ${CORPUS_WHERE} AND a.id NOT IN (SELECT article_id FROM article_term_stats)
    ORDER BY a.id`, [], {
    id: "number", title: "string", link: "string", image: "string", summary: "string", body: "string",
    date: "string", author: "string", hits: "number", tags: "string", meta_tags: "string",
    keywords: "string", publishedAt: "number", feedName: "string", sourceType: "string?",
  });
  if (!missing.ok) return missing;

  if (missing.value.length > 0) {
    const decoded = await dbRun("decode unindexed articles", () =>
      missing.value.map((row): RankableArticle => ({
        id: row.id, title: row.title, link: row.link, image: row.image, summary: row.summary,
        body: row.body, date: row.date, author: row.author, hits: row.hits,
        tags: stringList(row.tags), metaTags: stringList(row.meta_tags), keywords: stringList(row.keywords),
        feedName: row.feedName, publishedAt: row.publishedAt, sourceType: row.sourceType,
      })),
    );
    if (!decoded.ok) return decoded;
    const annotated = decoded.value.map((article) => ({ article, annotation: annotateArticle(article, medicalTerms) }));
    const written = await transaction(db, "index article medical terms", () => {
      const deletePostings = prepareStatement(db, "DELETE FROM article_term_postings WHERE article_id = ?");
      const insertPosting = prepareStatement(db, `INSERT INTO article_term_postings
        (article_id, term, title_count, summary_count, body_count, metadata_count,
          title_positions, summary_positions, body_positions, metadata_positions)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
      const upsertStats = prepareStatement(db, `INSERT INTO article_term_stats
        (article_id, title_length, summary_length, body_length, metadata_length)
        VALUES (?,?,?,?,?)
        ON CONFLICT(article_id) DO UPDATE SET
          title_length = excluded.title_length, summary_length = excluded.summary_length,
          body_length = excluded.body_length, metadata_length = excluded.metadata_length`);
      for (const { article, annotation } of annotated) {
        deletePostings.run(article.id);
        for (const [term, frequencies] of annotation.frequenciesByTerm) {
          const positions = annotation.positionsByTerm.get(term) ?? emptyPositions();
          insertPosting.run(
            article.id, term,
            frequencies.title, frequencies.summary, frequencies.body, frequencies.metadata,
            JSON.stringify(positions.title), JSON.stringify(positions.summary),
            JSON.stringify(positions.body), JSON.stringify(positions.metadata),
          );
        }
        upsertStats.run(
          article.id,
          annotation.fieldLengths.title, annotation.fieldLengths.summary,
          annotation.fieldLengths.body, annotation.fieldLengths.metadata,
        );
      }
    });
    if (!written.ok) return written;
  }

  const totals = await dbRows(db, "aggregate article term index", `
    SELECT COUNT(*) AS document_count,
      COALESCE(AVG(title_length), 0) AS avg_title,
      COALESCE(AVG(summary_length), 0) AS avg_summary,
      COALESCE(AVG(body_length), 0) AS avg_body,
      COALESCE(AVG(metadata_length), 0) AS avg_metadata
    FROM article_term_stats`, [], {
    document_count: "number", avg_title: "number", avg_summary: "number",
    avg_body: "number", avg_metadata: "number",
  });
  if (!totals.ok) return totals;
  const aggregate = totals.value[0];
  if (!aggregate) return err(appError("DB_ERROR", "aggregate article term index returned no row."));

  const averageFieldLengths: Record<MedicalField, number> = {
    title: aggregate.avg_title,
    summary: aggregate.avg_summary,
    body: aggregate.avg_body,
    metadata: aggregate.avg_metadata,
  };
  const unchanged = state !== null
    && state.vocabulary_fingerprint === fingerprint
    && state.document_count === aggregate.document_count
    && state.avg_title === aggregate.avg_title
    && state.avg_summary === aggregate.avg_summary
    && state.avg_body === aggregate.avg_body
    && state.avg_metadata === aggregate.avg_metadata;
  if (unchanged) return ok({ documentCount: aggregate.document_count, averageFieldLengths });

  const saved = await dbRun("save article term index state", () => {
    prepareStatement(db, `INSERT INTO article_term_index_state
      (id, vocabulary_fingerprint, document_count, avg_title, avg_summary, avg_body, avg_metadata, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        vocabulary_fingerprint = excluded.vocabulary_fingerprint,
        document_count = excluded.document_count, avg_title = excluded.avg_title,
        avg_summary = excluded.avg_summary, avg_body = excluded.avg_body,
        avg_metadata = excluded.avg_metadata, updated_at = excluded.updated_at`)
      .run(fingerprint, aggregate.document_count, aggregate.avg_title, aggregate.avg_summary,
        aggregate.avg_body, aggregate.avg_metadata, new Date().toISOString());
  });
  if (!saved.ok) return saved;

  return ok({ documentCount: aggregate.document_count, averageFieldLengths });
}

const POSTING_ROW = {
  article_id: "number", term: "string",
  title_count: "number", summary_count: "number", body_count: "number", metadata_count: "number",
  title_positions: "string", summary_positions: "string", body_positions: "string", metadata_positions: "string",
} as const satisfies Shape;

interface DecodedPosting {
  readonly articleId: number;
  readonly term: string;
  readonly posting: MedicalTermPosting;
}

async function loadAnnotations(
  db: Db,
  articles: readonly RankableArticle[],
): Promise<Result<Map<number, ArticleAnnotation>, AppError>> {
  const ids = articles.map((article) => article.id);
  const statsByArticleId = new Map<number, Record<MedicalField, number>>();
  const postingsByArticleId = new Map<number, Map<string, MedicalTermPosting>>();

  for (const part of chunk(ids, 500)) {
    const statsRows = await dbRows(db, "load article term field lengths", `
      SELECT article_id, title_length, summary_length, body_length, metadata_length
      FROM article_term_stats WHERE article_id IN (${placeholders(part.length)})`, part, {
      article_id: "number", title_length: "number", summary_length: "number",
      body_length: "number", metadata_length: "number",
    });
    if (!statsRows.ok) return statsRows;
    for (const row of statsRows.value) {
      statsByArticleId.set(row.article_id, {
        title: row.title_length, summary: row.summary_length,
        body: row.body_length, metadata: row.metadata_length,
      });
    }

    const postingRows = await dbRows(db, "load article term postings", `
      SELECT article_id, term, title_count, summary_count, body_count, metadata_count,
        title_positions, summary_positions, body_positions, metadata_positions
      FROM article_term_postings WHERE article_id IN (${placeholders(part.length)})`,
    part, POSTING_ROW);
    if (!postingRows.ok) return postingRows;
    const decoded = await dbRun("decode article term postings", () =>
      postingRows.value.map((row): DecodedPosting => ({
        articleId: row.article_id,
        term: row.term,
        posting: {
          frequencies: {
            title: row.title_count, summary: row.summary_count,
            body: row.body_count, metadata: row.metadata_count,
          },
          positions: {
            title: decodePositions(row.title_positions),
            summary: decodePositions(row.summary_positions),
            body: decodePositions(row.body_positions),
            metadata: decodePositions(row.metadata_positions),
          },
        },
      })),
    );
    if (!decoded.ok) return decoded;
    for (const entry of decoded.value) {
      let postings = postingsByArticleId.get(entry.articleId);
      if (!postings) {
        postings = new Map();
        postingsByArticleId.set(entry.articleId, postings);
      }
      postings.set(entry.term, entry.posting);
    }
  }

  const annotations = new Map<number, ArticleAnnotation>();
  for (const article of articles) {
    const postings = postingsByArticleId.get(article.id) ?? new Map<string, MedicalTermPosting>();
    const frequenciesByTerm = new Map<string, TermFrequencies>();
    const positionsByTerm = new Map<string, TermPositions>();
    const terms = new Set(
      [...article.tags, ...article.metaTags, ...article.keywords].map(normalizeMedicalText).filter(Boolean),
    );
    for (const [term, posting] of postings) {
      frequenciesByTerm.set(term, posting.frequencies);
      positionsByTerm.set(term, posting.positions);
      terms.add(term);
    }
    annotations.set(article.id, {
      terms,
      frequenciesByTerm,
      positionsByTerm,
      fieldLengths: statsByArticleId.get(article.id) ?? { title: 0, summary: 0, body: 0, metadata: 0 },
      ...scoreArticleSignals(article),
    });
  }
  return ok(annotations);
}

async function loadDocumentFrequencies(
  db: Db,
  terms: readonly string[],
): Promise<Result<Map<string, number>, AppError>> {
  const frequencies = new Map<string, number>();
  for (const part of chunk(terms, 500)) {
    const rows = await dbRows(db, "load article term document frequencies", `
      SELECT term, COUNT(*) AS df FROM article_term_postings
      WHERE term IN (${placeholders(part.length)}) GROUP BY term`,
    part, { term: "string", df: "number" });
    if (!rows.ok) return rows;
    for (const row of rows.value) frequencies.set(row.term, row.df);
  }
  return ok(frequencies);
}

/**
 * Load BM25 scoring data for the candidate articles from the persistent whole-corpus index.
 * Corpus statistics (document count, average lengths, document frequency) cover all stored
 * articles of the medical/drug/discovery feeds, not only the candidates passed in.
 */
export async function loadCorpusMedicalIndex(
  db: Db,
  articles: readonly RankableArticle[],
  medicalTerms: MedicalTermIndex,
): Promise<Result<MedicalArticleIndex, AppError>> {
  const synced = await syncArticleTermIndex(db, medicalTerms);
  if (!synced.ok) return synced;

  const annotations = await loadAnnotations(db, articles);
  if (!annotations.ok) return annotations;
  const terms = new Set<string>();
  for (const annotation of annotations.value.values()) {
    for (const term of annotation.frequenciesByTerm.keys()) terms.add(term);
  }
  const documentFrequencies = await loadDocumentFrequencies(db, [...terms]);
  if (!documentFrequencies.ok) return documentFrequencies;

  return ok({
    annotationsByArticleId: annotations.value,
    postingsByTerm: new Map(),
    documentFrequencyByTerm: documentFrequencies.value,
    averageFieldLengths: synced.value.averageFieldLengths,
    documentCount: synced.value.documentCount,
  });
}
