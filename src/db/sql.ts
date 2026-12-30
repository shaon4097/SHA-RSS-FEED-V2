// The database boundary. node:sqlite throws on any SQL problem (a locked file, a bad
// statement, a full disk), so every call goes through capture() and comes back as a
// Result with code DB_ERROR. Rows are checked against a shape: no `as` casts.

import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { capture } from "../core/capture.js";
import { appError, type AppError } from "../core/errors.js";
import { hasShape, isStringArray, type RowOf, type Shape } from "../core/guards.js";
import { err, ok, type Result } from "../core/result.js";

export type Db = DatabaseSync;
export type Params = readonly SQLInputValue[];

const statementCache = new WeakMap<Db, Map<string, StatementSync>>();

/** Reuses a prepared statement per database connection. Call inside dbRun/transaction. */
export function prepareStatement(db: Db, sql: string): StatementSync {
  let statements = statementCache.get(db);
  if (!statements) {
    statements = new Map<string, StatementSync>();
    statementCache.set(db, statements);
  }
  const cached = statements.get(sql);
  if (cached) return cached;
  const statement = db.prepare(sql);
  statements.set(sql, statement);
  return statement;
}

/** Runs synchronous database work and returns its value or a DB_ERROR. */
export function dbRun<T>(what: string, work: () => T): Promise<Result<T, AppError>> {
  return capture("DB_ERROR", what, work);
}

/** SELECT rows and check each against `shape`. */
export async function dbRows<S extends Shape>(
  db: Db,
  what: string,
  sql: string,
  params: Params,
  shape: S,
): Promise<Result<RowOf<S>[], AppError>> {
  const rows = await dbRun(what, () => prepareStatement(db, sql).all(...params));
  if (!rows.ok) return rows;
  const typed = rows.value.filter((row): row is RowOf<S> => hasShape(row, shape));
  if (typed.length !== rows.value.length) return err(appError("DB_ERROR", `${what}: a row has an unexpected shape.`));
  return ok(typed);
}

/** SELECT at most one row; null when there is none. */
export async function dbRow<S extends Shape>(
  db: Db,
  what: string,
  sql: string,
  params: Params,
  shape: S,
): Promise<Result<RowOf<S> | null, AppError>> {
  const rows = await dbRows(db, what, sql, params, shape);
  return rows.ok ? ok(rows.value[0] ?? null) : rows;
}

/** INSERT / UPDATE / DELETE; answers how many rows changed. */
export async function dbChange(db: Db, what: string, sql: string, params: Params): Promise<Result<number, AppError>> {
  const run = await dbRun(what, () => prepareStatement(db, sql).run(...params));
  return run.ok ? ok(Number(run.value.changes)) : run;
}

/**
 * Runs `work` inside BEGIN ... COMMIT. If any statement fails, ROLLBACK: nothing is written
 * (the Atomic guarantee for storage). `work` is synchronous, so nothing else can run on this
 * connection in the middle of the transaction.
 */
export async function transaction(db: Db, what: string, work: () => void): Promise<Result<void, AppError>> {
  const done = await dbRun(what, () => {
    db.exec("BEGIN");
    work();
    db.exec("COMMIT");
  });
  if (!done.ok) await dbRun(`${what} (rollback)`, () => (db.isTransaction ? db.exec("ROLLBACK") : undefined));
  return done.ok ? ok(undefined) : done;
}

/** A JSON text column holding a list of strings; anything else reads as []. Used inside dbRun. */
export function stringList(text: string): string[] {
  const parsed: unknown = JSON.parse(text || "[]");
  return isStringArray(parsed) ? parsed : [];
}
