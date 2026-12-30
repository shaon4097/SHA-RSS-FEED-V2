// Feed parser main procedure: XML -> tokens (lexer FSM) -> nesting check -> feed (builder FSM).

import type { Result } from "../result";
import { tokenizeXml } from "./lexer";
import { validateXmlStructure } from "./validate";
import { buildParsedFeed } from "./builder";
import type { ParsedFeed, ParseError } from "./types";

export { normalizeNewsItem } from "./normalizeNewsItem";
export type { FeedFormat, NewsItem, ParsedFeed, ParseError, ParseErrorCode, Token, XmlNode } from "./types";
export type { Result } from "../result";

export function parseXmlFeed(xml: string): Result<ParsedFeed, ParseError> {
  const tokens = tokenizeXml(xml);
  if (!tokens.success) return tokens;

  const valid = validateXmlStructure(tokens.data);
  if (!valid.success) return valid;

  return buildParsedFeed(valid.data);
}
