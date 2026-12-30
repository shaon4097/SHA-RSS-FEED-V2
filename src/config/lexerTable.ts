// LEXER TRANSITION TABLE: data only. Turns XML characters into tokens.
// The engine is src/fsm/machine.ts, the functions live in src/parser/lexerActions.ts.

import { never, type Transition } from "@rss/fsm";
import type { LexCtx, LexEvent, LexState } from "../parser/types.js";
import {
  append, skip, flushText, openQuote, emitTag, emitCdata, isClosingQuote, hasTagName,
} from "../parser/lexerActions.js";

/** Which text at the current position raises which event. Longer patterns first. Anything else is CHAR. */
export const lexerEvents: ReadonlyArray<readonly [string, LexEvent]> = [
  ["![CDATA[", "CDATA_START"],
  ["!--", "COMMENT_START"],
  ["!", "BANG"],
  ["]]>", "CDATA_END"],
  ["-->", "COMMENT_END"],
  ["<", "LT"],
  [">", "GT"],
  ['"', "QUOTE"],
  ["'", "QUOTE"],
  ["?", "BANG"],
];

export const lexerTable: Transition<LexState, LexEvent, LexCtx>[] = [
  // from          event             to            condition / guard                                  action
  // TEXT emits plain text before '<'; TAG_OPEN then selects tag, comment, CDATA, or PI parsing.
  { from: "TEXT",      event: "LT",            to: "TAG_OPEN",                                                 action: flushText },
  { from: "TEXT",      event: "EOF",           to: "DONE",                                                     action: flushText },
  { from: "TEXT",      event: "*",             to: "TEXT",                                                     action: append },

  { from: "TAG_OPEN",  event: "CDATA_START",   to: "CDATA",                                                    action: skip(8) },
  { from: "TAG_OPEN",  event: "COMMENT_START", to: "COMMENT",                                                  action: skip(3) },
  { from: "TAG_OPEN",  event: "BANG",          to: "PI",                                                       action: skip(1) },  // <?xml ?>, <!DOCTYPE>
  { from: "TAG_OPEN",  event: "*",             to: "TAG" },                                                                         // not consumed: TAG reads it

  // TAG_QUOTE keeps '>' inside a quoted attribute from prematurely ending the tag.
  { from: "TAG",       event: "QUOTE",         to: "TAG_QUOTE",                                                action: openQuote },
  { from: "TAG",       event: "GT",            to: "TEXT",      guard: hasTagName, error: "MALFORMED_TAG",     action: emitTag },
  { from: "TAG",       event: "*",             to: "TAG",                                                      action: append },

  { from: "TAG_QUOTE", event: "QUOTE",         to: "TAG",       condition: isClosingQuote,                     action: append },
  { from: "TAG_QUOTE", event: "*",             to: "TAG_QUOTE",                                                action: append },   // ">" inside quotes is safe

  { from: "CDATA",     event: "CDATA_END",     to: "TEXT",                                                     action: emitCdata },
  { from: "CDATA",     event: "*",             to: "CDATA",                                                    action: append },

  { from: "COMMENT",   event: "COMMENT_END",   to: "TEXT",                                                     action: skip(3) },
  { from: "COMMENT",   event: "*",             to: "COMMENT",                                                  action: skip(1) },

  { from: "PI",        event: "GT",            to: "TEXT",                                                     action: skip(1) },
  { from: "PI",        event: "*",             to: "PI",                                                       action: skip(1) },

  // Input ended anywhere but TEXT: the XML was cut off.
  { from: "TAG_OPEN",  event: "EOF",           to: "TAG_OPEN",  guard: never, error: "UNEXPECTED_EOF" },
  { from: "TAG",       event: "EOF",           to: "TAG",       guard: never, error: "UNEXPECTED_EOF" },
  { from: "TAG_QUOTE", event: "EOF",           to: "TAG_QUOTE", guard: never, error: "UNEXPECTED_EOF" },
  { from: "CDATA",     event: "EOF",           to: "CDATA",     guard: never, error: "UNEXPECTED_EOF" },
  { from: "COMMENT",   event: "EOF",           to: "COMMENT",   guard: never, error: "UNEXPECTED_EOF" },
  { from: "PI",        event: "EOF",           to: "PI",        guard: never, error: "UNEXPECTED_EOF" },
];
