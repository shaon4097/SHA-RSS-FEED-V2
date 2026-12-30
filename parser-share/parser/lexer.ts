// Lexer: runs xmlLexerTransitionTable.ts over the XML, one character position at a time.

import { ok, fail, type Result } from "../result";
import { TableDrivenStateMachine } from "../fsm/src";
import { xmlLexerEventPatterns, xmlLexerTransitionTable } from "../xmlLexerTransitionTable";
import { createParseError } from "./errors";
import type { XmlLexerContext, XmlLexerEvent, XmlLexerState, ParseError, Token } from "./types";

// Index the event patterns by first character, so most characters cost one Map lookup.
const byFirstChar = new Map<string, Array<readonly [string, XmlLexerEvent]>>();
for (const entry of xmlLexerEventPatterns) {
  byFirstChar.set(entry[0][0], [...(byFirstChar.get(entry[0][0]) ?? []), entry]);
}

/** Which event the text at position i raises. */
export function classifyXmlCharacter(xml: string, i: number): XmlLexerEvent {
  if (i >= xml.length) return "EOF";
  return byFirstChar.get(xml[i])?.find(([pattern]) => xml.startsWith(pattern, i))?.[1] ?? "CHAR";
}

export function tokenizeXml(xml: string): Result<Token[], ParseError> {
  const ctx: XmlLexerContext = { xml, i: 0, buf: "", quote: "", tokens: [] };
  const fsm = new TableDrivenStateMachine<XmlLexerState, XmlLexerEvent, XmlLexerContext>(xmlLexerTransitionTable, "TEXT");

  while (fsm.state !== "DONE") {
    const state = fsm.state;
    const r = fsm.send(classifyXmlCharacter(xml, ctx.i), ctx);
    if (!r.success) return fail(createParseError(r.error, state));
  }
  return ok(ctx.tokens);
}
