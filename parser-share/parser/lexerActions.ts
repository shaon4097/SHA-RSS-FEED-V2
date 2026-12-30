// Conditions, guards and actions used by the lexer transition table (config/xmlLexerTransitionTable.ts).

import { decode, tagTokens } from "./xmlHelpers";
import type { XmlLexerContext } from "./types";

// ---------- conditions / guards ----------

/** Inside an attribute value only the same quote character closes it. */
export const isClosingQuote = (c: XmlLexerContext): boolean => c.xml[c.i] === c.quote;

/** "<>" and "< />" have no tag name. */
export const hasTagName = (c: XmlLexerContext): boolean => {
  const raw = c.buf.trim();
  return raw.startsWith("/") || raw.replace(/\/$/, "").trim() !== "";
};

// ---------- actions ----------

export const append = (c: XmlLexerContext): void => {
  c.buf += c.xml[c.i];
  c.i++;
};

export const skip = (n: number) => (c: XmlLexerContext): void => {
  c.i += n;
};

export const flushText = (c: XmlLexerContext): void => {
  if (c.buf) c.tokens.push({ type: "text", value: decode(c.buf) });
  c.buf = "";
  c.i++;
};

export const openQuote = (c: XmlLexerContext): void => {
  c.quote = c.xml[c.i];
  append(c);
};

export const emitTag = (c: XmlLexerContext): void => {
  c.tokens.push(...tagTokens(c.buf));
  c.buf = "";
  c.i++;
};

export const emitCdata = (c: XmlLexerContext): void => {
  c.tokens.push({ type: "cdata", value: c.buf });
  c.buf = "";
  c.i += 3;   // "]]>"
};
