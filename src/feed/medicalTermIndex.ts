import { appError, type AppError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { dbRows, type Db } from "../db/sql.js";
import { MedicalPhraseMatcher, normalizeMedicalText } from "./phraseMatcher.js";

export interface MedicalTermIndex {
  readonly matcher: MedicalPhraseMatcher;
  readonly weightByTerm: ReadonlyMap<string, number>;
  readonly substringTerms: ReadonlySet<string>;
}

const SUBSTRING_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Load the live SQLite vocabulary so filtering and ranking use the same terms and weights. */
export async function loadMedicalTermIndex(db: Db): Promise<Result<MedicalTermIndex, AppError>> {
  const rows = await dbRows(db, "load medical terminology", `
    SELECT normalized_term AS term, weight
    FROM medical_terms
    WHERE normalized_term != ''
    ORDER BY term`,
  [], { term: "string", weight: "number" });
  if (!rows.ok) return rows;
  if (rows.value.some((row) => !Number.isFinite(row.weight) || row.weight < 0 || row.weight > 1)) {
    return err(appError("CONFIG_ERROR", "Medical term weights must be finite numbers from 0 to 1."));
  }

  const weightByTerm = new Map<string, number>();
  for (const row of rows.value) {
    const term = normalizeMedicalText(row.term);
    if (!term) continue;
    const current = weightByTerm.get(term);
    if (current === undefined || row.weight > current) weightByTerm.set(term, row.weight);
  }

  const terms = [...weightByTerm.keys()];
  return ok({
    matcher: new MedicalPhraseMatcher(terms),
    weightByTerm,
    substringTerms: new Set(terms.filter((term) => SUBSTRING_SCRIPT.test(term))),
  });
}

/** Match normalized vocabulary phrases, including scripts that do not use spaces between words. */
export function medicalTermMatches(text: string, index: MedicalTermIndex): Set<string> {
  return new Set(medicalTermCounts(text, index).keys());
}

/** Match normalized vocabulary phrases and retain their occurrence counts. */
export function medicalTermCounts(text: string, index: MedicalTermIndex): Map<string, number> {
  const counts = index.matcher.countMatches(text);
  const normalized = normalizeMedicalText(text);
  for (const term of index.substringTerms) {
    let count = 0;
    let offset = normalized.indexOf(term);
    while (offset !== -1) {
      count++;
      offset = normalized.indexOf(term, offset + term.length);
    }
    if (count > 0) counts.set(term, count);
  }
  return counts;
}
