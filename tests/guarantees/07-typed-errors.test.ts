// Extra guarantee 7, One typed error: every failure in the app is an AppError with a known code.
// The checks below run in the COMPILER: each @ts-expect-error line must be a type error,
// or `tsc` fails the build. So these mistakes can never reach run time.

import test from "node:test";
import assert from "node:assert/strict";
import { type AppError, type AppErrorCode, appError, fromFsmError, isAppError } from "../../src/core/errors.js";
import { assertNever } from "../../src/core/never.js";
import { err, type Result } from "../../src/core/result.js";

/** Handles every code. Delete one case and `tsc` reports assertNever's argument. */
function advice(code: AppErrorCode): string {
  switch (code) {
    case "INVALID_URL": case "BAD_REQUEST": case "REQUEST_TOO_LARGE": case "NOT_FOUND": return "fix the request";
    case "FETCH_FAILED": case "FETCH_TIMEOUT": case "HTTP_ERROR": case "TOO_MANY_REDIRECTS": case "BUSY": return "try later";
    case "FEED_TOO_LARGE": case "INVALID_XML": case "UNSUPPORTED_FORMAT": case "FEED_NOT_FOUND": return "check the feed";
    case "DB_ERROR": case "CONFIG_ERROR": case "INTERNAL_ERROR": return "check the server";
    default: return assertNever(code);
  }
}

test("every error code has advice, and the compiler checks the list is complete", () => {
  assert.equal(advice("BUSY"), "try later");
});

// Never called: these lines exist for the compiler. (At run time AppError is frozen too.)
function compileTimeChecks(): void {
  // @ts-expect-error -- an unknown error code does not compile
  void appError("NOT_A_CODE", "x");
  // @ts-expect-error -- a Result<_, AppError> cannot carry a plain string as its error
  const wrong: Result<number, AppError> = err("a string");
  void wrong;
  // @ts-expect-error -- an AppError is read-only
  appError("BUSY", "x").code = "DB_ERROR";
}

test("mistakes with errors are compile errors, and AppError is frozen at run time too", () => {
  void compileTimeChecks;
  const error = appError("BUSY", "x");
  assert.equal(Object.isFrozen(error), true);
});

test("library (Symlab FSM) errors become AppErrors with our codes", () => {
  const mapped = fromFsmError({ code: "HANDLER_TIMEOUT", message: "slow" });
  assert.ok(isAppError(mapped));
  assert.equal(mapped.code, "INTERNAL_ERROR"); // not made by the library itself, so not trusted as one
});
