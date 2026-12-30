import { appError, type AppError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { dbRows, stringList, type Db } from "../db/sql.js";
import { MedicalPhraseMatcher, normalizeMedicalText, type PhraseOccurrence } from "./phraseMatcher.js";
import { classifyMedicalTerm } from "./termMetadata.js";

export const MEDICAL_CONCEPT_CATEGORIES = [
  "disease-disorders",
  "medical-treatments",
  "drugs-pharmaceuticals",
  "clinical-trials",
  "medical-research",
  "diagnostics",
  "public-health",
  "healthcare-technology",
  "medical-devices",
  "epidemiology",
  "medical-organizations",
  "unclassified",
] as const;

export type MedicalConceptCategory = typeof MEDICAL_CONCEPT_CATEGORIES[number];

export interface TerminologyCode {
  readonly source: string;
  readonly code: string;
  readonly display: string;
  readonly sourceUrl: string;
  readonly release: string;
}

export interface MedicalConcept {
  readonly canonicalTerm: string;
  readonly preferredTerm: string;
  readonly category: MedicalConceptCategory;
  readonly weight: number;
  readonly synonyms: readonly string[];
  readonly abbreviations: readonly string[];
  readonly terminologyCodes: readonly TerminologyCode[];
}

export interface MedicalTermIndex {
  readonly matcher: MedicalPhraseMatcher;
  readonly weightByTerm: ReadonlyMap<string, number>;
  readonly conceptByCanonical: ReadonlyMap<string, MedicalConcept>;
  readonly conceptsByAlias: ReadonlyMap<string, readonly MedicalConcept[]>;
  readonly termsByCategory: ReadonlyMap<MedicalConceptCategory, ReadonlyMap<string, MedicalConcept>>;
  readonly substringTerms: ReadonlySet<string>;
}

const SUBSTRING_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const CATEGORY_ALIASES = new Map<string, MedicalConceptCategory>([
  ["disease", "disease-disorders"],
  ["disease disorders", "disease-disorders"],
  ["symptom", "disease-disorders"],
  ["anatomy", "disease-disorders"],
  ["procedure", "medical-treatments"],
  ["medical treatment", "medical-treatments"],
  ["drug", "drugs-pharmaceuticals"],
  ["diagnostic", "diagnostics"],
  ["public health", "public-health"],
  ["nutrition", "public-health"],
  ["clinical trial", "clinical-trials"],
  ["clinical trials", "clinical-trials"],
  ["medical research", "medical-research"],
  ["research", "medical-research"],
  ["healthcare technology", "healthcare-technology"],
  ["medical device", "medical-devices"],
  ["medical devices", "medical-devices"],
  ["epidemiology", "epidemiology"],
  ["medical organization", "medical-organizations"],
  ["medical organizations", "medical-organizations"],
]);

function categoryFor(rawCategory: string, term: string): MedicalConceptCategory {
  const normalized = normalizeMedicalText(rawCategory);
  const mapped = CATEGORY_ALIASES.get(normalized)
    ?? MEDICAL_CONCEPT_CATEGORIES.find((category) => normalizeMedicalText(category) === normalized)
    ?? null;
  if (mapped && mapped !== "unclassified") return mapped;
  const inferred = classifyMedicalTerm(term).category;
  return CATEGORY_ALIASES.get(normalizeMedicalText(inferred))
    ?? MEDICAL_CONCEPT_CATEGORIES.find((category) => normalizeMedicalText(category) === normalizeMedicalText(inferred))
    ?? "unclassified";
}

function addAlias(
  aliasesByKey: Map<string, Map<string, MedicalConcept>>,
  alias: string,
  concept: MedicalConcept,
): void {
  const normalized = normalizeMedicalText(alias);
  if (!normalized) return;
  let concepts = aliasesByKey.get(normalized);
  if (!concepts) {
    concepts = new Map();
    aliasesByKey.set(normalized, concepts);
  }
  concepts.set(concept.canonicalTerm, concept);
}

/** Load the live SQLite vocabulary and build category and alias maps for consistent matching. */
export async function loadMedicalTermIndex(db: Db): Promise<Result<MedicalTermIndex, AppError>> {
  const rows = await dbRows(db, "load medical terminology", `
    SELECT term, normalized_term, category, weight, synonyms, abbreviations
    FROM medical_terms
    WHERE normalized_term != ''
    ORDER BY normalized_term` ,
  [], {
    term: "string",
    normalized_term: "string",
    category: "string",
    weight: "number",
    synonyms: "string",
    abbreviations: "string",
  });
  if (!rows.ok) return rows;
  if (rows.value.some((row) => !Number.isFinite(row.weight) || row.weight < 0 || row.weight > 1)) {
    return err(appError("CONFIG_ERROR", "Medical term weights must be finite numbers from 0 to 1."));
  }

  const mappings = await dbRows(db, "load terminology concept mappings", `
    SELECT source, normalized_term, code, display, source_url, release
    FROM terminology_mappings
    ORDER BY normalized_term, source, code
  `, [], {
    source: "string",
    normalized_term: "string",
    code: "string",
    display: "string",
    source_url: "string",
    release: "string",
  });
  if (!mappings.ok) return mappings;
  const mappingsByTerm = new Map<string, TerminologyCode[]>();
  for (const mapping of mappings.value) {
    const key = normalizeMedicalText(mapping.normalized_term);
    const existing = mappingsByTerm.get(key) ?? [];
    existing.push({
      source: mapping.source,
      code: mapping.code,
      display: mapping.display,
      sourceUrl: mapping.source_url,
      release: mapping.release,
    });
    mappingsByTerm.set(key, existing);
  }

  const termsByCategory = new Map<MedicalConceptCategory, Map<string, MedicalConcept>>(
    MEDICAL_CONCEPT_CATEGORIES.map((category) => [category, new Map()]),
  );
  const conceptByCanonical = new Map<string, MedicalConcept>();
  const aliasesByKey = new Map<string, Map<string, MedicalConcept>>();
  for (const row of rows.value) {
    const canonicalTerm = normalizeMedicalText(row.normalized_term);
    if (!canonicalTerm) continue;
    const synonyms = stringList(row.synonyms).map(normalizeMedicalText).filter(Boolean);
    const abbreviations = stringList(row.abbreviations).map(normalizeMedicalText).filter(Boolean);
    const concept: MedicalConcept = {
      canonicalTerm,
      preferredTerm: row.term,
      category: categoryFor(row.category, row.term),
      weight: row.weight,
      synonyms,
      abbreviations,
      terminologyCodes: mappingsByTerm.get(canonicalTerm) ?? [],
    };
    const categoryTerms = termsByCategory.get(concept.category);
    categoryTerms?.set(canonicalTerm, concept);
    conceptByCanonical.set(canonicalTerm, concept);
    addAlias(aliasesByKey, canonicalTerm, concept);
    for (const alias of [...synonyms, ...abbreviations]) addAlias(aliasesByKey, alias, concept);
  }

  const conceptsByAlias = new Map<string, readonly MedicalConcept[]>();
  const weightByTerm = new Map<string, number>();
  for (const [alias, concepts] of aliasesByKey) {
    const ordered = [...concepts.values()].sort((left, right) => left.canonicalTerm.localeCompare(right.canonicalTerm));
    conceptsByAlias.set(alias, ordered);
    for (const concept of ordered) {
      weightByTerm.set(concept.canonicalTerm, Math.max(weightByTerm.get(concept.canonicalTerm) ?? 0, concept.weight));
    }
  }
  const aliases = [...conceptsByAlias.keys()];

  return ok({
    matcher: new MedicalPhraseMatcher(aliases),
    weightByTerm,
    conceptByCanonical,
    conceptsByAlias,
    termsByCategory,
    substringTerms: new Set(aliases.filter((term) => SUBSTRING_SCRIPT.test(term))),
  });
}

function countSubstringOccurrences(text: string, term: string): number[] {
  const positions: number[] = [];
  let offset = text.indexOf(term);
  while (offset !== -1) {
    positions.push(offset);
    offset = text.indexOf(term, offset + term.length);
  }
  return positions;
}

function aliasMatchPositions(text: string, index: MedicalTermIndex): Map<string, PhraseOccurrence[]> {
  const normalized = normalizeMedicalText(text);
  const positions = index.matcher.matchPositions(normalized);
  for (const term of index.substringTerms) {
    const matches = countSubstringOccurrences(normalized, term);
    if (matches.length > 0) {
      positions.set(term, matches.map((start) => ({ start, end: start + term.length })));
    }
  }
  return positions;
}

/** Match aliases, synonyms and abbreviations and return canonical concepts. */
export function medicalTermMatches(text: string, index: MedicalTermIndex): Set<string> {
  const concepts = new Set<string>();
  for (const alias of aliasMatchPositions(text, index).keys()) {
    for (const concept of index.conceptsByAlias.get(alias) ?? []) concepts.add(concept.canonicalTerm);
  }
  return concepts;
}

export interface MedicalTermOccurrence extends PhraseOccurrence {
  readonly alias: string;
  readonly canonicalTerm: string;
}

/** Return canonical concept occurrences with offsets in the normalized article field. */
export function medicalTermOccurrences(text: string, index: MedicalTermIndex): MedicalTermOccurrence[] {
  const occurrences: MedicalTermOccurrence[] = [];
  for (const [alias, positions] of aliasMatchPositions(text, index)) {
    for (const concept of index.conceptsByAlias.get(alias) ?? []) {
      for (const position of positions) {
        occurrences.push({ ...position, alias, canonicalTerm: concept.canonicalTerm });
      }
    }
  }
  return occurrences.sort((left, right) => left.start - right.start || left.end - right.end);
}

/** Return occurrence counts keyed by canonical concept rather than by surface alias. */
export function medicalTermCounts(text: string, index: MedicalTermIndex): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [alias, positions] of aliasMatchPositions(text, index)) {
    for (const concept of index.conceptsByAlias.get(alias) ?? []) {
      counts.set(concept.canonicalTerm, (counts.get(concept.canonicalTerm) ?? 0) + positions.length);
    }
  }
  return counts;
}
