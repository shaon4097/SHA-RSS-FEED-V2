// Extra guarantee 12, Layered code: imports only go downwards and no files import each other in a
// loop. eslint's no-restricted-imports enforces the layers; this test also finds any cycle.

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../..");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : full.endsWith(".ts") ? [full] : [];
  });
}

test("no import cycles in src/", () => {
  const all = files(path.join(ROOT, "src"));
  const graph = new Map(all.map((file) => [file, [...readFileSync(file, "utf8").matchAll(/from\s+"(\.[^"]+)"/g)]
    .map((m) => path.resolve(path.dirname(file), (m[1] ?? "").replace(/\.js$/, ".ts")))]));
  const done = new Set<string>();
  const cycles: string[] = [];
  const visit = (file: string, trail: string[]): void => {
    if (trail.includes(file)) {
      cycles.push([...trail.slice(trail.indexOf(file)), file].map((f) => path.relative(ROOT, f)).join(" -> "));
      return;
    }
    if (done.has(file)) return;
    for (const next of graph.get(file) ?? []) visit(next, [...trail, file]);
    done.add(file);
  };
  for (const file of all) visit(file, []);
  assert.deepEqual(cycles, []);
});
