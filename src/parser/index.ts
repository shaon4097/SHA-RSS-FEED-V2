// Feed parser main procedure: XML -> tokens (lexer FSM) -> nesting check -> feed (builder FSM).

import type { Result } from "../core/result.js";
import { tokenize } from "./lexer.js";
import { validateTokens } from "./validate.js";
import { build } from "./builder.js";
import type { ParsedFeed, ParseError } from "./types.js";

export { normalize } from "./normalize.js";
export type { FeedFormat, NewsItem, ParsedFeed, ParseError, ParseErrorCode, Token, XmlNode } from "./types.js";

/**
 * Parses an XML feed in stages: tokenize its characters, validate XML tag nesting,
 * then use the builder FSM to extract RSS/Atom feed metadata and item fields.
 */
export function parseFeed(xml: string): Result<ParsedFeed, ParseError> {
  const tokens = tokenize(xml);
  if (!tokens.ok) return tokens;

  const valid = validateTokens(tokens.value);
  if (!valid.ok) return valid;

  return build(valid.value);
}
