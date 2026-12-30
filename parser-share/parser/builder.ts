// Builder: runs feedBuilderTransitionTable.ts over the token list.

import { ok, fail, type Result } from "../result";
import { TableDrivenStateMachine } from "../fsm/src";
import { feedBuilderTransitionTable } from "../feedBuilderTransitionTable";
import { createParseError } from "./errors";
import type { FeedBuilderContext, FeedBuilderEvent, FeedBuilderState, FeedFormat, ParsedFeed, ParseError, Token } from "./types";

export function buildParsedFeed(tokens: Token[]): Result<ParsedFeed, ParseError> {
  const ctx: FeedBuilderContext = {
    token: { type: "text", value: "" },
    format: null,
    title: "",
    inTitle: false,
    item: null,
    stack: [],
    items: [],
  };
  const fsm = new TableDrivenStateMachine<FeedBuilderState, FeedBuilderEvent, FeedBuilderContext>(feedBuilderTransitionTable, "ROOT");

  for (const token of tokens) {
    ctx.token = token;
    const r = fsm.send(token.type, ctx);
    if (!r.success) return fail(createParseError(r.error, "name" in token ? token.name : fsm.state));
  }

  const end = fsm.send("EOF", ctx);
  if (!end.success) return fail(createParseError(end.error, fsm.state));

  // Reaching DONE means the ROOT row ran setFormat, so format is set.
  return ok({ format: ctx.format as FeedFormat, title: ctx.title.trim(), items: ctx.items });
}
