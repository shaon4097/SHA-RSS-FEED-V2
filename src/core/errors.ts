// The ONE error type of the whole app. Every layer (http, parser, db, fsm, server) reports
// failures as an AppError, so a caller handles one shape, and `switch (error.code)` with
// assertNever() is checked by the compiler for completeness.

import { type ErrorInfo, type FsmError, type FsmErrorCode, isFsmError } from "@fhr-den/symlab-fsm";
import { assertNever } from "./never.js";

export type AppErrorCode =
  // the outside world
  | "INVALID_URL"
  | "FETCH_FAILED"
  | "FETCH_TIMEOUT"
  | "HTTP_ERROR"
  | "TOO_MANY_REDIRECTS"
  | "FEED_TOO_LARGE"
  // feed content
  | "INVALID_XML"
  | "UNSUPPORTED_FORMAT"
  | "FEED_NOT_FOUND"
  // requests to our server
  | "BAD_REQUEST"
  | "REQUEST_TOO_LARGE"
  | "NOT_FOUND"
  | "BUSY"
  // our own storage and configuration
  | "DB_ERROR"
  | "CONFIG_ERROR"
  // a bug in this app
  | "INTERNAL_ERROR";

/** Plain, frozen data: it can be logged, sent as JSON, stored in a Symlab context. */
export interface AppError {
  readonly code: AppErrorCode;
  readonly message: string;
  /** HTTP status our API answers with. */
  readonly status: number;
  /** Trying again later may work (timeouts, 5xx, 429). */
  readonly retryable: boolean;
  /** The status the feed's own server sent, when there was one. */
  readonly sourceStatus: number | null;
}

/**
 * Default HTTP status per code. A Record over the union: adding a code without
 * giving it a status here is a compile error.
 */
const STATUS: Readonly<Record<AppErrorCode, number>> = {
  INVALID_URL: 400,
  FETCH_FAILED: 502,
  FETCH_TIMEOUT: 504,
  HTTP_ERROR: 502,
  TOO_MANY_REDIRECTS: 502,
  FEED_TOO_LARGE: 413,
  INVALID_XML: 422,
  UNSUPPORTED_FORMAT: 422,
  FEED_NOT_FOUND: 404,
  BAD_REQUEST: 400,
  REQUEST_TOO_LARGE: 413,
  NOT_FOUND: 404,
  BUSY: 409,
  DB_ERROR: 500,
  CONFIG_ERROR: 500,
  INTERNAL_ERROR: 500,
};

export interface AppErrorOptions {
  readonly status?: number;
  readonly retryable?: boolean;
  readonly sourceStatus?: number | null;
}

/** Builds an AppError. Status defaults by code; retryable defaults to false. */
export function appError(code: AppErrorCode, message: string, options: AppErrorOptions = {}): AppError {
  return Object.freeze({
    code,
    message,
    status: options.status ?? STATUS[code],
    retryable: options.retryable ?? false,
    sourceStatus: options.sourceStatus ?? null,
  });
}

/** The JSON body our API sends for an error. */
export interface ApiErrorResponse {
  readonly error: string;
  readonly code: AppErrorCode;
}

/**
 * An error a Symlab machine answered with, in our terms. A library error maps by code
 * (exhaustive: a new FsmErrorCode is a compile error in fsmCode); anything else is ours already.
 */
export function fromFsmError(error: FsmError | ErrorInfo): AppError {
  if (isAppError(error)) return error;
  if (isFsmError(error)) return appError(fsmCode(error.code), error.message);
  return appError("INTERNAL_ERROR", error.message);
}

function fsmCode(code: FsmErrorCode): AppErrorCode {
  switch (code) {
    case "NO_TRANSITION":
    case "GUARD_REJECTED":
    case "QUEUE_FULL":
    case "FINAL_STATE":
    case "STOPPED":
      return "BUSY";
    case "HANDLER_TIMEOUT":
      return "FETCH_TIMEOUT";
    case "INVALID_DATA":
    case "INVALID_REQUEST":
    case "UNKNOWN_EVENT":
      return "BAD_REQUEST";
    case "IDEMPOTENCY_CONFLICT":
    case "RECEIPTS_FULL":
    case "RECEIPT_STORE_FAILED":
    case "TIMER_FAILED":
    case "INVALID_DEFINITION":
    case "FOLLOW_INVALID":
    case "NOT_STARTED":
    case "ALREADY_STARTED":
    case "HANDLER_THREW":
    case "INVALID_HANDLER_RESULT":
    case "TOO_MANY_FAILURES":
    case "INTERNAL_ERROR":
      return "INTERNAL_ERROR";
    default:
      return assertNever(code);
  }
}

/** True for an AppError value (a plain object with a known code and a message). */
export function isAppError(value: unknown): value is AppError {
  if (typeof value !== "object" || value === null || !("code" in value) || !("message" in value)) return false;
  return typeof value.code === "string" && Object.hasOwn(STATUS, value.code) && typeof value.message === "string";
}
