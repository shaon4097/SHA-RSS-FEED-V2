import { realClock, type Scheduler } from "@fhr-den/symlab-fsm";
import { appError, type AppError } from "../core/errors.js";
import { isRecord } from "../core/guards.js";
import { err, ok, type Result } from "../core/result.js";
import { waitFor } from "../core/wait.js";
import { settings } from "../config/settings.js";
import { dbChange, dbRow, dbRows, prepareStatement, transaction, type Db } from "../db/sql.js";
import { normalizeMedicalText } from "./phraseMatcher.js";

const SOURCE = "WHO ICD-11 MMS";

interface IcdMapping {
  readonly code: string;
  readonly display: string;
  readonly sourceUrl: string;
}

export interface IcdMappingSyncDeps {
  getAccessToken(): Promise<Result<string, AppError>>;
  searchTerm(token: string, term: string): Promise<Result<unknown, AppError>>;
}

export interface IcdMappingSyncSummary {
  readonly skipped: boolean;
  readonly complete: boolean;
  readonly mappedCount: number;
}

function isRecent(timestamp: string | null, now: number, intervalMs: number): boolean {
  if (!timestamp) return false;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) && parsed > now - intervalMs;
}

function parseSearchResult(payload: unknown, normalizedTerm: string): Result<IcdMapping[], AppError> {
  if (!isRecord(payload) || !Array.isArray(payload["destinationEntities"])) {
    return err(appError("FETCH_FAILED", "WHO ICD API returned an unexpected search response."));
  }
  const mappings = new Map<string, IcdMapping>();
  for (const entity of payload["destinationEntities"]) {
    if (!isRecord(entity)) {
      return err(appError("FETCH_FAILED", "WHO ICD API returned a malformed search result."));
    }
    const title = entity["title"];
    const code = entity["theCode"];
    const id = entity["id"];
    if (typeof title !== "string" || typeof code !== "string" || typeof id !== "string") {
      return err(appError("FETCH_FAILED", "WHO ICD API returned a result without its title, code, or URI."));
    }
    if (normalizeMedicalText(title) !== normalizedTerm) continue;
    if (!/^[A-Za-z0-9.]+$/.test(code)) {
      return err(appError("FETCH_FAILED", "WHO ICD API returned an invalid MMS code."));
    }
    if (!/^https?:\/\/id\.who\.int\/icd\/entity\/\d+$/.test(id)) {
      return err(appError("FETCH_FAILED", "WHO ICD API returned an invalid entity URI."));
    }
    mappings.set(code, { code, display: title, sourceUrl: id.replace(/^http:/, "https:") });
  }
  return ok([...mappings.values()]);
}

export async function syncIcd11Mappings(
  db: Db,
  deps: IcdMappingSyncDeps,
  options: {
    readonly now?: number;
    readonly scheduler?: Scheduler;
    readonly intervalMs?: number;
    readonly batchSize?: number;
    readonly release?: string;
  } = {},
): Promise<Result<IcdMappingSyncSummary, AppError>> {
  const now = options.now ?? Date.now();
  const scheduler = options.scheduler ?? realClock;
  const intervalMs = options.intervalMs ?? settings.terminology.icdMappingSyncIntervalMs;
  const batchSize = Math.max(1, options.batchSize ?? settings.terminology.icdMappingsPerRound);
  const release = options.release ?? settings.terminology.icd11Release;
  if (!/^\d{4}-\d{2}$/.test(release)) {
    return err(appError("CONFIG_ERROR", "WHO ICD-11 release must use YYYY-MM format."));
  }
  const syncSource = `${SOURCE} ${release}`;
  const state = await dbRow(db, "read WHO ICD-11 mapping sync state",
    "SELECT last_attempt_at, last_success_at FROM terminology_sync_state WHERE source = ?",
    [syncSource], { last_attempt_at: "string", last_success_at: "string?" });
  if (!state.ok) return state;
  if (state.value && isRecent(state.value.last_success_at, now, intervalMs)) {
    return ok({ skipped: true, complete: true, mappedCount: 0 });
  }

  const attemptedAt = new Date(now).toISOString();
  const attempt = await dbChange(db, "record WHO ICD-11 mapping sync attempt", `
    INSERT INTO terminology_sync_state (source, last_attempt_at, last_success_at)
    VALUES (?, ?, NULL)
    ON CONFLICT(source) DO UPDATE SET last_attempt_at = excluded.last_attempt_at
  `, [syncSource, attemptedAt]);
  if (!attempt.ok) return attempt;

  const reset = await dbChange(db, "reset WHO ICD-11 mapping attempts", `
    DELETE FROM terminology_mapping_attempts
    WHERE source = ? AND release != ?
  `, [syncSource, release]);
  if (!reset.ok) return reset;
  const terms = await dbRows(db, "load existing terms for WHO ICD-11 mapping", `
    SELECT term, normalized_term
    FROM medical_terms AS term_row
    WHERE term_row.normalized_term != ''
      AND NOT EXISTS (
        SELECT 1 FROM terminology_mapping_attempts AS attempted
        WHERE attempted.source = ? AND attempted.release = ?
          AND attempted.normalized_term = term_row.normalized_term
      )
    ORDER BY term_row.normalized_term
    LIMIT ?
  `, [syncSource, release, batchSize], { term: "string", normalized_term: "string" });
  if (!terms.ok) return terms;

  if (terms.value.length === 0) {
    const finishedAt = new Date(now).toISOString();
    const completed = await transaction(db, "complete WHO ICD-11 mapping sync", () => {
      prepareStatement(db, `
        DELETE FROM terminology_mappings
        WHERE source = ?
          AND NOT EXISTS (
            SELECT 1 FROM medical_terms
            WHERE medical_terms.normalized_term = terminology_mappings.normalized_term
          )
      `).run(SOURCE);
      prepareStatement(db, "DELETE FROM terminology_mapping_attempts WHERE source = ? AND release = ?")
        .run(syncSource, release);
      prepareStatement(db, "UPDATE terminology_sync_state SET last_success_at = ? WHERE source = ?")
        .run(finishedAt, syncSource);
    });
    return completed.ok
      ? ok({ skipped: false, complete: true, mappedCount: 0 })
      : completed;
  }

  const token = await deps.getAccessToken();
  if (!token.ok) return token;
  const fetched: Array<{ readonly normalizedTerm: string; readonly mappings: readonly IcdMapping[] }> = [];
  for (const [index, term] of terms.value.entries()) {
    if (index > 0) {
      const waited = await waitFor(scheduler, settings.terminology.icdRequestIntervalMs);
      if (!waited.ok) return waited;
    }
    const result = await deps.searchTerm(token.value, term.term);
    if (!result.ok) return result;
    const mappings = parseSearchResult(result.value, normalizeMedicalText(term.normalized_term));
    if (!mappings.ok) return mappings;
    fetched.push({ normalizedTerm: term.normalized_term, mappings: mappings.value });
  }

  const syncedAt = new Date(now).toISOString();
  const complete = terms.value.length < batchSize;
  const synced = await transaction(db, "save WHO ICD-11 term mappings", () => {
    const deleteMappings = prepareStatement(db, "DELETE FROM terminology_mappings WHERE source = ? AND normalized_term = ?");
    const insertMapping = prepareStatement(db, `
      INSERT INTO terminology_mappings
        (source, normalized_term, code, display, source_url, release, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const markAttempt = prepareStatement(db, `
      INSERT INTO terminology_mapping_attempts (source, normalized_term, release, attempted_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(source, normalized_term, release) DO UPDATE SET attempted_at = excluded.attempted_at
    `);
    for (const item of fetched) {
      deleteMappings.run(SOURCE, item.normalizedTerm);
      for (const mapping of item.mappings) {
        insertMapping.run(
          SOURCE,
          item.normalizedTerm,
          mapping.code,
          mapping.display,
          mapping.sourceUrl,
          release,
          syncedAt,
        );
      }
      markAttempt.run(syncSource, item.normalizedTerm, release, syncedAt);
    }
    if (complete) {
      prepareStatement(db, `
        DELETE FROM terminology_mappings
        WHERE source = ?
          AND NOT EXISTS (
            SELECT 1 FROM medical_terms
            WHERE medical_terms.normalized_term = terminology_mappings.normalized_term
          )
      `).run(SOURCE);
      prepareStatement(db, "DELETE FROM terminology_mapping_attempts WHERE source = ? AND release = ?")
        .run(syncSource, release);
      prepareStatement(db, "UPDATE terminology_sync_state SET last_success_at = ? WHERE source = ?")
        .run(syncedAt, syncSource);
    }
  });
  return synced.ok
    ? ok({
      skipped: false,
      complete,
      mappedCount: fetched.reduce((sum, item) => sum + item.mappings.length, 0),
    })
    : synced;
}
