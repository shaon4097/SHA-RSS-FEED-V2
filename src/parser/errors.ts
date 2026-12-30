// Turns the error codes from the transition tables into ParseError values.

import type { ParseError, ParseErrorCode } from "./types.js";

const MESSAGES: Partial<Record<ParseErrorCode, (detail: string) => string>> = {
  MALFORMED_TAG: () => "Malformed XML tag.",
  UNEXPECTED_EOF: (state) => `XML ended unexpectedly while in state ${state}.`,
  UNSUPPORTED_FORMAT: (tag) => `Unsupported feed format: <${tag}>`,
  NOT_XML_FEED: () => "This is not an XML feed.",
  INCOMPLETE_ITEM: () => "Feed ended in the middle of an item.",
};

/** `code` comes from a table row's `error` column, or from the FSM engine itself. */
export function parseError(code: string, detail: string): ParseError {
  // Translate known FSM/XML error codes into readable messages; preserve unknown errors generically.
  const known = isParseErrorCode(code) ? code : null;
  const message = known ? MESSAGES[known] : undefined;
  return known && message
    ? { code: known, message: message(detail) }
    : { code: "PARSER_ERROR", message: `Parser error: ${code}` };
}

const CODES: readonly ParseErrorCode[] = [
  "MALFORMED_TAG", "UNEXPECTED_EOF", "UNSUPPORTED_FORMAT", "NOT_XML_FEED", "INCOMPLETE_ITEM", "MISMATCHED_TAG",
  "UNEXPECTED_CLOSING_TAG", "UNCLOSED_TAG", "MULTIPLE_ROOT", "TEXT_OUTSIDE_ROOT", "PARSER_ERROR",
];

/** A table row's error code, checked against the known ones (no cast). */
function isParseErrorCode(code: string): code is ParseErrorCode {
  return CODES.some((known) => known === code);
}
