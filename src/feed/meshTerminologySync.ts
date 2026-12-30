import { realClock, type Scheduler } from "@fhr-den/symlab-fsm";
import { capture } from "../core/capture.js";
import { appError, type AppError } from "../core/errors.js";
import { isRecord } from "../core/guards.js";
import { err, ok, type Result } from "../core/result.js";
import { waitFor } from "../core/wait.js";
import { settings } from "../config/settings.js";
import { dbChange, dbRow, prepareStatement, transaction, type Db } from "../db/sql.js";
import { normalizeMedicalText } from "./phraseMatcher.js";
import { classifyMedicalTerm } from "./termMetadata.js";

const SOURCE = "NLM MeSH RDF";
const SOURCE_URL = "https://id.nlm.nih.gov/mesh/";
const SPARQL_QUERY = `
  PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
  PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
  PREFIX meshv: <http://id.nlm.nih.gov/mesh/vocab#>
  SELECT DISTINCT ?descriptor ?label
  FROM <http://id.nlm.nih.gov/mesh>
  WHERE {
    ?descriptor a meshv:Descriptor ;
                meshv:active 1 ;
                rdfs:label ?label .
    FILTER (LANG(?label) = "en")
  }
  ORDER BY STR(?descriptor)
`;

interface MeshTerm {
  readonly uri: string;
  readonly label: string;
  readonly normalized: string;
}

export interface MeshSyncDeps {
  fetchPage(offset: number, limit: number): Promise<Result<string, AppError>>;
}

export interface MeshSyncSummary {
  readonly skipped: boolean;
  readonly termCount: number;
}

async function parsePage(payload: string): Promise<Result<MeshTerm[], AppError>> {
  const parsed = await capture("FETCH_FAILED", "NLM MeSH returned invalid JSON.", (): unknown => JSON.parse(payload));
  if (!parsed.ok) return parsed;
  if (!isRecord(parsed.value) || !isRecord(parsed.value["results"]) || !Array.isArray(parsed.value["results"]["bindings"])) {
    return err(appError("FETCH_FAILED", "NLM MeSH returned an unexpected SPARQL response."));
  }

  const terms: MeshTerm[] = [];
  for (const binding of parsed.value["results"]["bindings"]) {
    if (!isRecord(binding) || !isRecord(binding["descriptor"]) || !isRecord(binding["label"])) {
      return err(appError("FETCH_FAILED", "NLM MeSH returned a malformed descriptor row."));
    }
    const uri = binding["descriptor"]["value"];
    const label = binding["label"]["value"];
    if (
      typeof uri !== "string"
      || !/^https?:\/\/id\.nlm\.nih\.gov\/mesh\/D\d+$/.test(uri)
      || typeof label !== "string"
      || !label.trim()
      || label.length > 500
    ) {
      return err(appError("FETCH_FAILED", "NLM MeSH returned an invalid descriptor term."));
    }
    const normalized = normalizeMedicalText(label);
    if (!normalized) continue;
    terms.push({ uri, label: label.trim(), normalized });
  }
  return ok(terms);
}

function isRecent(timestamp: string | null, now: number, intervalMs: number): boolean {
  if (!timestamp) return false;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) && parsed > now - intervalMs;
}

export async function syncMeshTerms(
  db: Db,
  deps: MeshSyncDeps,
  options: {
    readonly now?: number;
    readonly scheduler?: Scheduler;
    readonly intervalMs?: number;
    readonly retryAfterMs?: number;
    readonly pageSize?: number;
    readonly maxPages?: number;
    readonly minimumTerms?: number;
  } = {},
): Promise<Result<MeshSyncSummary, AppError>> {
  const now = options.now ?? Date.now();
  const scheduler = options.scheduler ?? realClock;
  const intervalMs = options.intervalMs ?? settings.terminology.meshSyncIntervalMs;
  const retryAfterMs = options.retryAfterMs ?? settings.terminology.meshRetryAfterMs;
  const pageSize = Math.min(1000, Math.max(1, options.pageSize ?? settings.terminology.meshPageSize));
  const maxPages = Math.max(1, options.maxPages ?? settings.terminology.meshMaxPages);
  const minimumTerms = Math.max(1, options.minimumTerms ?? settings.terminology.meshMinimumTerms);
  const state = await dbRow(db, "read MeSH sync state",
    "SELECT last_attempt_at, last_success_at FROM terminology_sync_state WHERE source = ?",
    [SOURCE], { last_attempt_at: "string", last_success_at: "string?" });
  if (!state.ok) return state;
  if (state.value && (
    isRecent(state.value.last_attempt_at, now, retryAfterMs)
    || isRecent(state.value.last_success_at, now, intervalMs)
  )) {
    return ok({ skipped: true, termCount: 0 });
  }

  const attemptedAt = new Date(now).toISOString();
  const attempt = await dbChange(db, "record MeSH sync attempt", `
    INSERT INTO terminology_sync_state (source, last_attempt_at, last_success_at)
    VALUES (?, ?, NULL)
    ON CONFLICT(source) DO UPDATE SET last_attempt_at = excluded.last_attempt_at
  `, [SOURCE, attemptedAt]);
  if (!attempt.ok) return attempt;

  const terms = new Map<string, MeshTerm>();
  let offset = 0;
  let complete = false;
  for (let page = 0; page < maxPages; page++) {
    if (page > 0) {
      const waited = await waitFor(scheduler, settings.terminology.meshRequestIntervalMs);
      if (!waited.ok) return waited;
    }
    const response = await deps.fetchPage(offset, pageSize);
    if (!response.ok) return response;
    const parsed = await parsePage(response.value);
    if (!parsed.ok) return parsed;
    for (const term of parsed.value) {
      if (!terms.has(term.normalized)) terms.set(term.normalized, term);
    }
    offset += parsed.value.length;
    if (parsed.value.length < pageSize) {
      complete = true;
      break;
    }
  }
  if (!complete) return err(appError("FETCH_FAILED", "NLM MeSH sync exceeded its page limit; existing terms were kept."));
  if (terms.size < minimumTerms) {
    return err(appError("FETCH_FAILED", `NLM MeSH returned only ${terms.size} terms; existing terms were kept.`));
  }

  const synced = await transaction(db, "replace NLM MeSH terms", () => {
    prepareStatement(db, "DELETE FROM medical_terms WHERE source_name = ?").run(SOURCE);
    const insert = prepareStatement(db, `
      INSERT INTO medical_terms
        (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', ?)
      ON CONFLICT(normalized_term) DO UPDATE SET
        term = excluded.term,
        category = excluded.category,
        weight = excluded.weight,
        source_name = excluded.source_name,
        source_url = excluded.source_url,
        synonyms = excluded.synonyms,
        abbreviations = excluded.abbreviations,
        updated_at = excluded.updated_at
    `);
    for (const term of terms.values()) {
      const metadata = classifyMedicalTerm(term.label);
      insert.run(
        term.label,
        term.normalized,
        metadata.category,
        metadata.weight,
        SOURCE,
        term.uri || SOURCE_URL,
        new Date(now).toISOString(),
      );
    }
    prepareStatement(db, "UPDATE terminology_sync_state SET last_success_at = ? WHERE source = ?")
      .run(new Date(now).toISOString(), SOURCE);
  });
  return synced.ok ? ok({ skipped: false, termCount: terms.size }) : synced;
}

export function meshSparqlUrl(offset: number, limit: number): string {
  const params = new URLSearchParams({
    query: SPARQL_QUERY,
    format: "JSON",
    inference: "true",
    year: "current",
    limit: String(limit),
    offset: String(offset),
  });
  return `${SOURCE_URL}sparql?${params.toString()}`;
}
