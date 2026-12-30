// Checks tag nesting of the token list, independent of RSS / Atom rules.

import { ok, err, type Result } from "../core/result.js";
import type { ParseError, Token } from "./types.js";

interface Nesting {
  stack: string[];
  seenRoot: boolean;
  rootClosed: boolean;
}

function openTag(n: Nesting, name: string): ParseError | null {
  // Once the root has closed, another opening tag would create a second XML root.
  if (n.rootClosed) return { code: "MULTIPLE_ROOT", message: "XML contains multiple root elements." };
  n.seenRoot = true;
  n.stack.push(name);
  return null;
}

function closeTag(n: Nesting, name: string): ParseError | null {
  // Closing tags must match the most recently opened tag (the stack top).
  const expected = n.stack.pop();
  if (expected === undefined) return { code: "UNEXPECTED_CLOSING_TAG", message: `Unexpected closing tag </${name}>.` };
  if (expected !== name) return { code: "MISMATCHED_TAG", message: `Expected </${expected}>, received </${name}>.` };
  n.rootClosed = n.stack.length === 0;
  return null;
}

function textNode(n: Nesting, value: string): ParseError | null {
  // XML declarations may be surrounded by whitespace, but real text cannot sit outside the root.
  return n.stack.length === 0 && value.trim()
    ? { code: "TEXT_OUTSIDE_ROOT", message: "Non-whitespace text outside the XML root." }
    : null;
}

export function validateTokens(tokens: Token[]): Result<Token[], ParseError> {
  const n: Nesting = { stack: [], seenRoot: false, rootClosed: false };

  // Validate nesting before feed-specific extraction so malformed XML is rejected consistently.
  for (const t of tokens) {
    const error = t.type === "open" ? openTag(n, t.name)
      : t.type === "close" ? closeTag(n, t.name)
      : textNode(n, t.value);
    if (error) return err(error);
  }

  const open = n.stack.at(-1);
  if (open !== undefined) return err({ code: "UNCLOSED_TAG", message: `Unclosed tag <${open}>.` });
  if (!n.seenRoot) return err({ code: "NOT_XML_FEED", message: "This is not an XML feed." });
  return ok(tokens);
}
