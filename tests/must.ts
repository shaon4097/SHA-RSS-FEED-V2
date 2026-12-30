// Test helper: the value of a successful Result, or a failed test naming the error.
import assert from "node:assert/strict";
import type { AppError } from "../src/core/errors.js";
import type { Result } from "../src/core/result.js";

export function must<T>(result: Result<T, AppError>): T {
  if (!result.ok) assert.fail(`Expected success, got ${result.error.code}: ${result.error.message}`);
  return result.value;
}

/** The item at `index`, or a failed test: with noUncheckedIndexedAccess, list[i] may be undefined. */
export function nth<T>(list: readonly T[] | undefined, index: number): T {
  const item = list?.[index];
  if (item === undefined) assert.fail(`Expected an item at index ${index}.`);
  return item;
}

/** A value that must be present. */
export function present<T>(value: T | undefined | null, what = "value"): T {
  if (value === undefined || value === null) assert.fail(`Expected ${what} to be present.`);
  return value;
}
