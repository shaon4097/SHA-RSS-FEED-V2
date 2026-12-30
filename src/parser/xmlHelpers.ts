// Small XML helpers shared by the lexer and normalize().

import type { Attrs, Token } from "./types.js";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decodes named and numeric character references; unknown ones stay as written. */
export function decode(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (match: string, entity: string): string => {
    if (entity[0] === "#") {
      // Numeric XML references may be decimal or hexadecimal; invalid code points remain unchanged.
      const n = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[entity] ?? match;
  });
}

/** media:content -> content */
export function local(name: string): string {
  return name.split(":").pop() ?? name;
}

/** Turns the inside of "<...>" into tokens. A self-closing tag gives open + close. */
export function tagTokens(raw: string): Token[] {
  raw = raw.trim();
  if (raw.startsWith("/")) return [{ type: "close", name: local(raw.slice(1).trim()) }];

  // Expand self-closing XML tags to open+close tokens so the builder handles one token model.
  const selfClosing = raw.endsWith("/");
  const body = selfClosing ? raw.slice(0, -1).trim() : raw;
  const name = body.match(/^\S+/)?.[0];
  if (!name) return [];

  // shortcut: only quoted attribute values are read (href=x is skipped), see the regex-fail test.
  const attrs: Attrs = {};
  for (const a of body.slice(name.length).matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const attribute = a[1];
    if (attribute) attrs[local(attribute)] = decode(a[2] ?? a[3] ?? "");
  }

  const open: Token = { type: "open", name: local(name), attrs };
  return selfClosing ? [open, { type: "close", name: local(name) }] : [open];
}
