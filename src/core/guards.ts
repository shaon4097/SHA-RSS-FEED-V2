// Runtime type checks for data from outside the program (JSON bodies, feeds.json, database rows,
// API responses). They are type predicates, so after a check TypeScript knows the type:
// no `as` cast is ever needed.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((v) => typeof v === "string");
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The column kinds a database row may have. */
type Kind = "string" | "number" | "string?" | "number?";

type KindType<K extends Kind> = K extends "string"
  ? string
  : K extends "number"
    ? number
    : K extends "string?"
      ? string | null
      : number | null;

/** A row shape written once, e.g. { id: "string", count: "number" }. */
export type Shape = Readonly<Record<string, Kind>>;

/** The TypeScript type of a row with that shape. */
export type RowOf<S extends Shape> = { readonly [K in keyof S]: KindType<S[K]> };

/** True when `row` has every column of `shape`, each of the right kind. */
export function hasShape<S extends Shape>(row: unknown, shape: S): row is RowOf<S> {
  if (!isRecord(row)) return false;
  return Object.entries(shape).every(([column, kind]) => {
    const value = row[column];
    if (kind.endsWith("?") && value === null) return true;
    return typeof value === kind.replace("?", "");
  });
}
