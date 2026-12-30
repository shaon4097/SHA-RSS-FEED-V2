import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const readFeedTestFixture = (name: string): string =>
  readFileSync(resolve(__dirname, "../fixtures", name), "utf8");
