// Builder: runs config/builderTable.ts over the token list.

import { ok, err, type Result } from "../core/result.js";
import { StateMachine } from "@rss/fsm";
import { builderTable } from "../config/builderTable.js";
import { parseError } from "./errors.js";
import type { BuildCtx, ParsedFeed, ParseError, Token } from "./types.js";

/** Consumes validated XML tokens and collects the feed title and each item as nested fields. */
export function build(tokens: Token[]): Result<ParsedFeed, ParseError> {
  const ctx: BuildCtx = {
    token: { type: "text", value: "" },
    format: null,
    title: "",
    inTitle: false,
    item: null,
    stack: [],
    items: [],
  };
  const fsm = new StateMachine(builderTable, "ROOT");

  // Each token is one FSM event; the current token is available to transition guards/actions.
  for (const token of tokens) {
    ctx.token = token;
    const r = fsm.send(token.type, ctx);
    if (!r.ok) return err(parseError(r.error.code, "name" in token ? token.name : fsm.state));
  }

  // EOF lets the FSM distinguish a complete feed from an unfinished item or an empty document.
  const end = fsm.send("EOF", ctx);
  if (!end.ok) return err(parseError(end.error.code, fsm.state));

  // Reaching DONE means the ROOT row ran setFormat, so format is set; checked, not assumed.
  if (ctx.format === null) return err(parseError("UNSUPPORTED_FORMAT", fsm.state));
  return ok({ format: ctx.format, title: ctx.title.trim(), items: ctx.items });
}
