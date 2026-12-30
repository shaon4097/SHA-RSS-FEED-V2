// Turns the error codes from the transition tables into ParseError values.

import type { ParseError, ParseErrorCode } from "./types";

const MESSAGES: Partial<Record<ParseErrorCode, (detail: string) => string>> = {
  MALFORMED_TAG: () => "Malformed XML tag.",
  UNEXPECTED_EOF: (state) => `XML ended unexpectedly while in state ${state}.`,
  UNSUPPORTED_FORMAT: (tag) => `Unsupported feed format: <${tag}>`,
  NOT_XML_FEED: () => "This is not an XML feed.",
  INCOMPLETE_ITEM: () => "Feed ended in the middle of an item.",
};

/** `code` comes from a table row's `error` column, or from the FSM engine itself. */
export function createParseError(code: string, detail: string): ParseError {
  const message = MESSAGES[code as ParseErrorCode];
  return message
    ? { code: code as ParseErrorCode, message: message(detail) }
    : { code: "PARSER_ERROR", message: `Parser error: ${code}` };
}
