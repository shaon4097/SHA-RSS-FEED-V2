// Lexer: runs config/lexerTable.ts over the XML, one character position at a time.

import { ok, err, type Result } from "../core/result.js";
import { StateMachine } from "@rss/fsm";
import { lexerEvents, lexerTable } from "../config/lexerTable.js";
import { parseError } from "./errors.js";
import type { LexCtx, LexEvent, ParseError, Token } from "./types.js";

// Index the event patterns by first character, so most characters cost one Map lookup.
const byFirstChar = new Map<string, Array<readonly [string, LexEvent]>>();
// Group patterns by their first character so classification avoids checking every pattern.
for (const entry of lexerEvents) {
  const first = entry[0].charAt(0);
  byFirstChar.set(first, [...(byFirstChar.get(first) ?? []), entry]);
}

/** Which event the text at position i raises. */
export function classify(xml: string, i: number): LexEvent {
  if (i >= xml.length) return "EOF";
  // Match a known multi-character marker at this position; otherwise treat it as ordinary text.
  return byFirstChar.get(xml.charAt(i))?.find(([pattern]) => xml.startsWith(pattern, i))?.[1] ?? "CHAR";
}

/** Runs the lexer FSM until DONE, returning tokens or the first state-specific parse error. */
export function tokenize(xml: string): Result<Token[], ParseError> {
  const ctx: LexCtx = { xml, i: 0, buf: "", quote: "", tokens: [] };
  const fsm = new StateMachine(lexerTable, "TEXT");

  while (fsm.state !== "DONE") {
    const state = fsm.state;
    // The FSM action updates ctx (including the current character index) for this event.
    const r = fsm.send(classify(xml, ctx.i), ctx);
    if (!r.ok) return err(parseError(r.error.code, state));
  }
  return ok(ctx.tokens);
}
