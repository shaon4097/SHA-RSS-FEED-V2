// Sample RSS / Atom / HTML data for tests, kept apart from the test logic in tests/fixtures/.

import { readFileSync } from "node:fs";
import * as path from "node:path";

/** Compiled tests run from dist-server/tests, so the fixtures sit two folders up. */
export const fixture = (name: string): string =>
  readFileSync(path.resolve(import.meta.dirname, "../../tests/fixtures", name), "utf8");
