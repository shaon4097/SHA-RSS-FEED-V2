// Extra guarantee 8, Validated input: data from outside (JSON files, the database, request bodies)
// is checked by a guard before use. No `any`, no `as` casts (eslint enforces both).

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hasShape } from "../../src/core/guards.js";
import { readSeedFeeds } from "../../src/db/database.js";
import { dbRows } from "../../src/db/sql.js";

const tempJson = (content: string): string => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "seeds-")), "feeds.json");
  fs.writeFileSync(file, content);
  return file;
};

test("feeds.json that is not JSON, or has the wrong shape, is a CONFIG_ERROR naming the problem", async () => {
  for (const content of ["{broken", "{}", '[{"id": 1}]', '[{"id":"a","name":"A","url":"u","metadata":{"n":1}}]']) {
    const result = await readSeedFeeds(tempJson(content));
    assert.equal(!result.ok && result.error.code, "CONFIG_ERROR", content);
  }
});

test("a database row of the wrong shape is refused, not trusted", async () => {
  const db = new DatabaseSync(":memory:");
  const rows = await dbRows(db, "odd row", "SELECT 'text' AS id", [], { id: "number" });
  assert.equal(!rows.ok && rows.error.code, "DB_ERROR");
});

test("hasShape checks every column's kind, null only where allowed", () => {
  assert.equal(hasShape({ id: 1, name: null }, { id: "number", name: "string?" }), true);
  assert.equal(hasShape({ id: 1, name: null }, { id: "number", name: "string" }), false);
  assert.equal(hasShape("not a row", { id: "number" }), false);
});
