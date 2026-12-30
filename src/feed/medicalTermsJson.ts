import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { capture, settle } from "../core/capture.js";
import { appError, type AppError } from "../core/errors.js";
import { isRecord, isStringArray } from "../core/guards.js";
import { err, ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { dbRow, dbRows, prepareStatement, stringList, transaction, type Db } from "../db/sql.js";
import { classifyMedicalTerm, MEDICAL_TERM_CATEGORIES } from "./termMetadata.js";
import { normalizeMedicalText } from "./phraseMatcher.js";

const CATEGORY_REVIEW_THRESHOLD = 100;

interface MedicalTermExport {
  readonly term: string;
  readonly normalized_term: string;
  readonly category: string;
  readonly specificity: "generic" | "specific";
  readonly weight: number;
  readonly source_name: string;
  readonly source_url: string;
  readonly synonyms: readonly string[];
  readonly abbreviations: readonly string[];
  readonly terminology_codes: readonly TerminologyCodeExport[];
  readonly updated_at: string;
}

interface TerminologyCodeExport {
  readonly source: string;
  readonly code: string;
  readonly display: string;
  readonly source_url: string;
  readonly release: string;
  readonly updated_at: string;
}

function seedTerms(value: unknown, now: string): Result<MedicalTermExport[], AppError> {
  let entries: unknown[];
  if (Array.isArray(value)) {
    entries = value;
  } else if (isRecord(value) && Array.isArray(value["terms"])) {
    entries = value["terms"];
  } else if (isRecord(value) && isRecord(value["terms_by_category"])) {
    entries = [];
    for (const [category, group] of Object.entries(value["terms_by_category"])) {
      if (!Array.isArray(group)) {
        return err(appError("CONFIG_ERROR", `medical-terms.json category "${category}" must contain a term array.`));
      }
      for (const item of group) {
        if (!isRecord(item)) return err(appError("CONFIG_ERROR", `medical-terms.json category "${category}" has an invalid term.`));
        entries.push({
          ...item,
          category: typeof item["category"] === "string" ? item["category"] : category,
        });
      }
    }
  } else {
    return err(appError("CONFIG_ERROR", "medical-terms.json must contain terms or terms_by_category."));
  }

  const terms = new Map<string, MedicalTermExport>();
  for (const entry of entries) {
    if (typeof entry !== "string" && !isRecord(entry)) {
      return err(appError("CONFIG_ERROR", "medical-terms.json contains a term with an invalid shape."));
    }
    const rawTerm = typeof entry === "string" ? entry : entry["term"];
    if (typeof rawTerm !== "string" || !rawTerm.trim()) {
      return err(appError("CONFIG_ERROR", "medical-terms.json contains a missing or empty term."));
    }
    const term = rawTerm.trim();
    const normalized = normalizeMedicalText(term);
    if (!normalized) continue;
    const inferred = classifyMedicalTerm(term);
    const category = typeof entry === "string" ? inferred.category
      : typeof entry["category"] === "string" ? entry["category"] : inferred.category;
    const sourceName = typeof entry === "string" ? "Legacy medical terms JSON"
      : typeof entry["source_name"] === "string" ? entry["source_name"] : "Imported medical terms JSON";
    const sourceUrl = typeof entry === "string" ? "" : typeof entry["source_url"] === "string" ? entry["source_url"] : "";
    const weight = typeof entry === "string" ? inferred.weight
      : typeof entry["weight"] === "number" && Number.isFinite(entry["weight"]) ? entry["weight"] : inferred.weight;
    const synonyms = typeof entry === "string" ? [] : isStringArray(entry["synonyms"]) ? entry["synonyms"] : [];
    const abbreviations = typeof entry === "string" ? [] : isStringArray(entry["abbreviations"]) ? entry["abbreviations"] : [];
    const rawCodes = typeof entry === "string" ? [] : entry["terminology_codes"] ?? [];
    if (!Array.isArray(rawCodes)) {
      return err(appError("CONFIG_ERROR", "medical-terms.json terminology_codes must contain a mapping array."));
    }
    const terminologyCodes: TerminologyCodeExport[] = [];
    for (const rawCode of rawCodes) {
      if (
        !isRecord(rawCode)
        || typeof rawCode["source"] !== "string" || !rawCode["source"].trim()
        || typeof rawCode["code"] !== "string" || !rawCode["code"].trim()
        || typeof rawCode["display"] !== "string" || !rawCode["display"].trim()
        || typeof rawCode["source_url"] !== "string"
        || typeof rawCode["release"] !== "string"
        || typeof rawCode["updated_at"] !== "string"
      ) {
        return err(appError("CONFIG_ERROR", "medical-terms.json contains an invalid terminology code mapping."));
      }
      terminologyCodes.push({
        source: rawCode["source"].trim(),
        code: rawCode["code"].trim(),
        display: rawCode["display"].trim(),
        source_url: rawCode["source_url"],
        release: rawCode["release"],
        updated_at: rawCode["updated_at"],
      });
    }
    const updatedAt = typeof entry === "string" ? now
      : typeof entry["updated_at"] === "string" ? entry["updated_at"] : now;
    if (!terms.has(normalized)) {
      terms.set(normalized, {
        term,
        normalized_term: normalized,
        category,
        specificity: inferred.specificity,
        weight,
        source_name: sourceName,
        source_url: sourceUrl,
        synonyms,
        abbreviations,
        terminology_codes: terminologyCodes,
        updated_at: updatedAt,
      });
    }
  }
  return ok([...terms.values()]);
}

export async function bootstrapMedicalTermsJson(db: Db, file: string): Promise<Result<number, AppError>> {
  const count = await dbRow(db, "count medical terms before JSON bootstrap",
    "SELECT COUNT(*) AS count FROM medical_terms", [], { count: "number" });
  if (!count.ok) return count;
  if (count.value?.count !== 0 || !existsSync(file)) return ok(0);

  const contents = await settle("CONFIG_ERROR", `Could not read ${file}`, readFile(file, "utf8"));
  if (!contents.ok) return contents;
  const parsed = await capture("CONFIG_ERROR", "medical-terms.json is not valid JSON.", (): unknown => JSON.parse(contents.value));
  if (!parsed.ok) return parsed;
  const terms = seedTerms(parsed.value, new Date().toISOString());
  if (!terms.ok) return terms;
  if (terms.value.length === 0) return ok(0);

  const imported = await transaction(db, "bootstrap medical terminology from JSON", () => {
    const insert = prepareStatement(db, `
      INSERT INTO medical_terms
        (term, normalized_term, category, weight, source_name, source_url, synonyms, abbreviations, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(normalized_term) DO NOTHING
    `);
    for (const term of terms.value) {
      insert.run(
        term.term,
        term.normalized_term,
        term.category,
        term.weight,
        term.source_name,
        term.source_url,
        JSON.stringify(term.synonyms),
        JSON.stringify(term.abbreviations),
        term.updated_at,
      );
    }
    const insertMapping = prepareStatement(db, `
      INSERT OR IGNORE INTO terminology_mappings
        (source, normalized_term, code, display, source_url, release, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const term of terms.value) {
      for (const mapping of term.terminology_codes) {
        insertMapping.run(
          mapping.source,
          term.normalized_term,
          mapping.code,
          mapping.display,
          mapping.source_url,
          mapping.release,
          mapping.updated_at || term.updated_at,
        );
      }
    }
  });
  return imported.ok ? ok(terms.value.length) : imported;
}

export async function generateMedicalTermsJson(db: Db, file: string): Promise<Result<number, AppError>> {
  const rows = await dbRows(db, "load medical terms for JSON export", `
    SELECT term, normalized_term, category, weight, source_name, source_url,
           synonyms, abbreviations, updated_at
    FROM medical_terms
    WHERE trim(term) != ''
    ORDER BY term COLLATE NOCASE, term`,
  [], {
    term: "string",
    normalized_term: "string",
    category: "string",
    weight: "number",
    source_name: "string",
    source_url: "string",
    synonyms: "string",
    abbreviations: "string",
    updated_at: "string",
  });
  if (!rows.ok) return rows;
  if (rows.value.length === 0) return ok(0);

  const mappings = await dbRows(db, "load terminology code mappings for JSON export", `
    SELECT source, normalized_term, code, display, source_url, release, updated_at
    FROM terminology_mappings
    ORDER BY source, normalized_term, code
  `, [], {
    source: "string",
    normalized_term: "string",
    code: "string",
    display: "string",
    source_url: "string",
    release: "string",
    updated_at: "string",
  });
  if (!mappings.ok) return mappings;

  const mappingsByTerm = new Map<string, TerminologyCodeExport[]>();
  for (const mapping of mappings.value) {
    const termMappings = mappingsByTerm.get(mapping.normalized_term) ?? [];
    termMappings.push({
      source: mapping.source,
      code: mapping.code,
      display: mapping.display,
      source_url: mapping.source_url,
      release: mapping.release,
      updated_at: mapping.updated_at,
    });
    mappingsByTerm.set(mapping.normalized_term, termMappings);
  }

  const terms = await capture("DB_ERROR", "Could not decode medical term annotations", () =>
    rows.value.map((row) => ({
      term: row.term,
      normalized_term: row.normalized_term,
      category: row.category,
      specificity: classifyMedicalTerm(row.term).specificity,
      weight: row.weight,
      source_name: row.source_name,
      source_url: row.source_url,
      synonyms: stringList(row.synonyms),
      abbreviations: stringList(row.abbreviations),
      terminology_codes: mappingsByTerm.get(row.normalized_term) ?? [],
      updated_at: row.updated_at,
    })));
  if (!terms.ok) return terms;

  const sources = [...new Set([
    ...terms.value.map((term) => term.source_name),
    ...mappings.value.map((mapping) => mapping.source),
  ].filter(Boolean))].sort();
  const categories = [...new Set([
    ...MEDICAL_TERM_CATEGORIES,
    ...terms.value.map((term) => term.category),
  ])].sort();
  const termsByCategory = Object.fromEntries(categories.map((category) => [
    category,
    terms.value.filter((term) => term.category === category),
  ]));
  const categorySummary = categories.map((category) => {
    const termCount = termsByCategory[category]?.length ?? 0;
    return {
      category,
      term_count: termCount,
      percent_of_total: Number((termCount / terms.value.length * 100).toFixed(2)),
      coverage_status: termCount === 0 ? "empty" : termCount < CATEGORY_REVIEW_THRESHOLD ? "needs_review" : "populated",
    };
  });
  const dataUpdatedAt = terms.value.reduce(
    (latest, term) => term.updated_at > latest ? term.updated_at : latest,
    terms.value[0]?.updated_at ?? "",
  );
  const mappingsUpdatedAt = mappings.value.reduce(
    (latest, mapping) => mapping.updated_at > latest ? mapping.updated_at : latest,
    dataUpdatedAt,
  );
  const contents = `${JSON.stringify({
    metadata: {
      schema_version: 3,
      description: "Automatically generated medical terminology export. SQLite is the source of truth.",
      source_of_truth: "rss.db:medical_terms + terminology_mappings",
      data_updated_at: mappingsUpdatedAt,
      term_count: terms.value.length,
      sources,
      category_summary: categorySummary,
      category_review_threshold: CATEGORY_REVIEW_THRESHOLD,
      category_coverage_note: "needs_review means fewer than the threshold; it is a distribution warning, not proof of missing terms.",
      annotation_method: "Category, specificity, and weight are app-derived heuristics; terminology code mappings retain source attribution.",
      mesh_sync: {
        provider: "NLM MeSH RDF",
        source_url: "https://id.nlm.nih.gov/mesh/",
        scope: "Active English descriptor labels",
        sync_interval_days: settings.terminology.meshSyncIntervalMs / (24 * 60 * 60 * 1000),
        includes_synonyms: false,
        includes_definitions: false,
      },
    },
    terms_by_category: termsByCategory,
  }, null, 2)}\n`;
  if (existsSync(file)) {
    const current = await settle("CONFIG_ERROR", `Could not read ${file}`, readFile(file, "utf8"));
    if (!current.ok) return current;
    if (current.value === contents) return ok(rows.value.length);
  }

  const temporary = `${file}.tmp`;
  const written = await settle("CONFIG_ERROR", `Could not write ${temporary}`, writeFile(temporary, contents, "utf8"));
  if (!written.ok) return written;
  const replaced = await settle("CONFIG_ERROR", `Could not replace ${file}`, rename(temporary, file));
  return replaced.ok ? ok(rows.value.length) : replaced;
}
