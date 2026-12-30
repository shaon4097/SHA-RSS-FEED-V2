import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { capture } from "../core/capture.js";
import { appError, type AppError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { dbChange, dbRow, dbRows, prepareStatement, transaction, type Db } from "../db/sql.js";
import { normalizeMedicalText } from "./phraseMatcher.js";

const SOURCE = "SNOMED CT";
const SNOMED_FULLY_SPECIFIED_NAME = "900000000000003001";
const SNOMED_SYNONYM = "900000000000013009";
const RF2_HEADER = "id\teffectiveTime\tactive\tmoduleId\tconceptId\tlanguageCode\ttypeId\tterm\tcaseSignificanceId";

interface SnomedMapping {
  readonly normalizedTerm: string;
  readonly code: string;
  readonly display: string;
  readonly effectiveTime: string;
}

export interface SnomedMappingSyncSummary {
  readonly skipped: boolean;
  readonly mappingCount: number;
}

interface ParsedSnapshot {
  readonly malformed: boolean;
  readonly mappings: readonly SnomedMapping[];
  readonly release: string;
}

function isRecent(timestamp: string | null, now: number, intervalMs: number): boolean {
  if (!timestamp) return false;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) && parsed > now - intervalMs;
}

async function parseSnapshot(
  descriptionFile: string,
  knownTerms: ReadonlySet<string>,
): Promise<Result<ParsedSnapshot, AppError>> {
  const parsed = await capture("CONFIG_ERROR", "Could not read the SNOMED CT RF2 description snapshot.", async () => {
    const mappings = new Map<string, SnomedMapping>();
    let release = "";
    let lineNumber = 0;
    let malformed = false;
    const lines = createInterface({
      input: createReadStream(descriptionFile, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });

    for await (const line of lines) {
      lineNumber++;
      if (lineNumber === 1) {
        if (line !== RF2_HEADER) {
          malformed = true;
          break;
        }
        continue;
      }
      if (!line) continue;
      const fields = line.split("\t");
      const id = fields[0];
      const effectiveTime = fields[1];
      const active = fields[2];
      const conceptId = fields[4];
      const languageCode = fields[5];
      const typeId = fields[6];
      const term = fields[7];
      if (
        fields.length !== 9
        || !id || !/^\d+$/.test(id)
        || !effectiveTime || !/^\d{8}$/.test(effectiveTime)
        || (active !== "0" && active !== "1")
        || !conceptId || !/^\d+$/.test(conceptId)
        || !languageCode
        || !typeId
        || typeof term !== "string"
      ) {
        malformed = true;
        break;
      }
      if (
        active !== "1"
        || languageCode !== "en"
        || (typeId !== SNOMED_FULLY_SPECIFIED_NAME && typeId !== SNOMED_SYNONYM)
      ) continue;

      const normalizedTerm = normalizeMedicalText(term);
      if (!knownTerms.has(normalizedTerm)) continue;
      const mapping = { normalizedTerm, code: conceptId, display: term, effectiveTime };
      mappings.set(`${normalizedTerm}\u0000${conceptId}`, mapping);
      if (effectiveTime > release) release = effectiveTime;
    }

    return { malformed, mappings: [...mappings.values()], release };
  });
  if (!parsed.ok) return parsed;
  if (parsed.value.malformed || !parsed.value.release) {
    return err(appError("CONFIG_ERROR", "The SNOMED CT file must be a non-empty English RF2 Description Snapshot."));
  }
  return ok(parsed.value);
}

export async function syncSnomedMappings(
  db: Db,
  descriptionFile: string,
  options: {
    readonly now?: number;
    readonly intervalMs?: number;
    readonly retryAfterMs?: number;
    readonly minimumMappings?: number;
  } = {},
): Promise<Result<SnomedMappingSyncSummary, AppError>> {
  const now = options.now ?? Date.now();
  const intervalMs = options.intervalMs ?? settings.terminology.snomedSyncIntervalMs;
  const retryAfterMs = options.retryAfterMs ?? settings.terminology.meshRetryAfterMs;
  const minimumMappings = Math.max(1, options.minimumMappings ?? settings.terminology.snomedMinimumMappings);
  const state = await dbRow(db, "read SNOMED CT mapping sync state",
    "SELECT last_attempt_at, last_success_at FROM terminology_sync_state WHERE source = ?",
    [SOURCE], { last_attempt_at: "string", last_success_at: "string?" });
  if (!state.ok) return state;
  if (state.value && (
    isRecent(state.value.last_attempt_at, now, retryAfterMs)
    || isRecent(state.value.last_success_at, now, intervalMs)
  )) {
    return ok({ skipped: true, mappingCount: 0 });
  }

  const attemptedAt = new Date(now).toISOString();
  const attempt = await dbChange(db, "record SNOMED CT mapping sync attempt", `
    INSERT INTO terminology_sync_state (source, last_attempt_at, last_success_at)
    VALUES (?, ?, NULL)
    ON CONFLICT(source) DO UPDATE SET last_attempt_at = excluded.last_attempt_at
  `, [SOURCE, attemptedAt]);
  if (!attempt.ok) return attempt;

  const termRows = await dbRows(db, "load existing terms for SNOMED CT mapping",
    "SELECT normalized_term FROM medical_terms WHERE normalized_term != ''", [],
    { normalized_term: "string" });
  if (!termRows.ok) return termRows;
  const knownTerms = new Set(termRows.value.map((row) => normalizeMedicalText(row.normalized_term)).filter(Boolean));
  const snapshot = await parseSnapshot(descriptionFile, knownTerms);
  if (!snapshot.ok) return snapshot;
  if (snapshot.value.mappings.length < minimumMappings) {
    return err(appError(
      "FETCH_FAILED",
      `SNOMED CT mapped only ${snapshot.value.mappings.length} existing terms; previous mappings were kept.`,
    ));
  }

  const syncedAt = new Date(now).toISOString();
  const synced = await transaction(db, "replace SNOMED CT term mappings", () => {
    prepareStatement(db, "DELETE FROM terminology_mappings WHERE source = ?").run(SOURCE);
    const insert = prepareStatement(db, `
      INSERT INTO terminology_mappings
        (source, normalized_term, code, display, source_url, release, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const mapping of snapshot.value.mappings) {
      insert.run(
        SOURCE,
        mapping.normalizedTerm,
        mapping.code,
        mapping.display,
        `https://snomed.info/id/${mapping.code}`,
        snapshot.value.release,
        syncedAt,
      );
    }
    prepareStatement(db, "UPDATE terminology_sync_state SET last_success_at = ? WHERE source = ?")
      .run(syncedAt, SOURCE);
  });
  return synced.ok
    ? ok({ skipped: false, mappingCount: snapshot.value.mappings.length })
    : synced;
}
