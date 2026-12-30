// The ONLY bridge between code that may throw (Node and browser built-ins: JSON.parse,
// node:sqlite, node:fs, fetch, localStorage...) and our Result world.
//
// There is no try/catch here either. Two facts of JavaScript do the work:
//   1. a throw inside a Promise executor becomes a rejection, and
//   2. promise.then(onValue, onFailure) turns both outcomes into a value.
// So the result is always a Result, and the returned promise never rejects.
//
//   const parsed = await capture("CONFIG_ERROR", "feeds.json is not JSON", () => JSON.parse(text));
//   if (!parsed.ok) return parsed;           // AppError, typed

import { type AppError, type AppErrorCode, appError } from "./errors.js";
import { err, ok, type Result } from "./result.js";

/** Runs `run` (sync or async) and returns its value or the AppError it became. Never rejects. */
export function capture<T>(code: AppErrorCode, what: string, run: () => T | PromiseLike<T>): Promise<Result<T, AppError>> {
  return new Promise<T>((resolve) => resolve(run())).then(
    (value) => ok(value),
    (thrown: unknown) => err(appError(code, `${what}: ${describeThrown(thrown)}`)),
  );
}

/** Waits for a promise from outside code and returns a Result. Never rejects. */
export function settle<T>(code: AppErrorCode, what: string, work: PromiseLike<T>): Promise<Result<T, AppError>> {
  return capture(code, what, () => work);
}

/** A readable sentence for anything that was thrown. */
export function describeThrown(thrown: unknown): string {
  if (typeof thrown === "string") return thrown;
  if (thrown instanceof Error) return thrown.message;
  return Object.prototype.toString.call(thrown);
}

/**
 * Starts work nobody waits for (a refresh round, a metadata lookup). Even if a bug makes it
 * throw, the failure is logged and the process keeps running: no unhandled rejection.
 */
export function background(what: string, work: () => Promise<unknown>, log: (message: string) => void = console.error): void {
  void capture("INTERNAL_ERROR", what, work).then((result) => {
    if (!result.ok) log(`[${what}] ${result.error.message}`);
  });
}
