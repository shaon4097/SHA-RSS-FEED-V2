// Conditions, guards and actions used by the lexer transition table (config/lexerTable.ts).

import { decode, tagTokens } from "./xmlHelpers.js";
import type { LexCtx } from "./types.js";

// ---------- conditions / guards ----------

/** Inside an attribute value only the same quote character closes it. */
export const isClosingQuote = (c: LexCtx): boolean => c.xml[c.i] === c.quote;

/** "<>" and "< />" have no tag name. */
export const hasTagName = (c: LexCtx): boolean => {
  const raw = c.buf.trim();
  return raw.startsWith("/") || raw.replace(/\/$/, "").trim() !== "";
};

// ---------- actions ----------

export const append = (c: LexCtx): void => {
  // Consume one character into the current tag/text/CDATA buffer.
  c.buf += c.xml.charAt(c.i);
  c.i++;
};

export const skip = (n: number) => (c: LexCtx): void => {
  c.i += n;
};

export const flushText = (c: LexCtx): void => {
  // Emit text accumulated outside markup, decoding XML entities before the builder sees it.
  if (c.buf) c.tokens.push({ type: "text", value: decode(c.buf) });
  c.buf = "";
  c.i++;
};

export const openQuote = (c: LexCtx): void => {
  c.quote = c.xml.charAt(c.i);
  append(c);
};

export const emitTag = (c: LexCtx): void => {
  // Convert a complete raw tag into open/close token(s), then advance past ">".
  c.tokens.push(...tagTokens(c.buf));
  c.buf = "";
  c.i++;
};

export const emitCdata = (c: LexCtx): void => {
  // CDATA contents are literal text, so do not decode entity-looking sequences inside them.
  c.tokens.push({ type: "cdata", value: c.buf });
  c.buf = "";
  c.i += 3;   // "]]>"
};
