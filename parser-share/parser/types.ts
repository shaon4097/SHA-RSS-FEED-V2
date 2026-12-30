// Types for the feed parser: tokens, parsed feed, errors, and the two FSMs' states, events and contexts.

export type FeedFormat = "rss" | "atom" | "rss1";

export type Attrs = Record<string, string>;

export type Token =
  | { type: "open"; name: string; attrs: Attrs }
  | { type: "close"; name: string }
  | { type: "text" | "cdata"; value: string };

/** A recursive XML node: an element can contain further XML elements. */
export interface XmlNode {
  name: string;
  attrs: Attrs;
  text: string;
  children: XmlNode[];
}

export interface ParsedFeed {
  format: FeedFormat;
  title: string;
  /** Every field of an item in document order (nested fields also sit in `children`). */
  items: XmlNode[][];
}

/** One article after normalizeNewsItem(): the common shape every feed format maps to. */
export interface NewsItem {
  guid: string;
  title: string;
  link: string;
  date: string;
  ts: number;
  image: string;
  summary: string;
  body: string;
  author: string;
}

export type ParseErrorCode =
  | "MALFORMED_TAG"
  | "UNEXPECTED_EOF"
  | "UNSUPPORTED_FORMAT"
  | "NOT_XML_FEED"
  | "INCOMPLETE_ITEM"
  | "MISMATCHED_TAG"
  | "UNEXPECTED_CLOSING_TAG"
  | "UNCLOSED_TAG"
  | "MULTIPLE_ROOT"
  | "TEXT_OUTSIDE_ROOT"
  | "PARSER_ERROR";

export interface ParseError {
  code: ParseErrorCode;
  message: string;
}

// ---------- Lexer FSM: characters -> tokens ----------

export type XmlLexerState = "TEXT" | "TAG_OPEN" | "TAG" | "TAG_QUOTE" | "CDATA" | "COMMENT" | "PI" | "DONE";

export type XmlLexerEvent =
  | "LT" | "GT" | "QUOTE" | "BANG"
  | "CDATA_START" | "CDATA_END" | "COMMENT_START" | "COMMENT_END"
  | "CHAR" | "EOF";

export interface XmlLexerContext {
  xml: string;
  i: number;
  buf: string;
  /** The quote character that opened the current attribute value. */
  quote: string;
  tokens: Token[];
}

// ---------- Builder FSM: tokens -> feed items ----------

export type FeedBuilderState = "ROOT" | "CHANNEL" | "ITEM" | "FIELD" | "DONE";

export type FeedBuilderEvent = Token["type"] | "EOF";

export interface FeedBuilderContext {
  token: Token;
  format: FeedFormat | null;
  title: string;
  inTitle: boolean;
  item: XmlNode[] | null;
  /** Open fields of the current item, innermost last. */
  stack: XmlNode[];
  items: XmlNode[][];
}
