import test from "node:test";
import assert from "node:assert/strict";
import { isAllowedOrigin, parseAllowedOrigins } from "../src/server/origins.js";

test("origin allowlist accepts exact HTTP origins and rejects malformed entries", () => {
  const accepted = parseAllowedOrigins("https://reader.example.com, http://localhost:3000");
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.deepEqual([...accepted.value], ["https://reader.example.com", "http://localhost:3000"]);
  }
  assert.equal(parseAllowedOrigins("https://reader.example.com/path").ok, false);
  assert.equal(parseAllowedOrigins("file://reader.example.com").ok, false);
});

test("requests allow same-origin and configured origins, but reject cross-origin and opaque origins", () => {
  const configured = new Set(["https://api.example.com"]);
  assert.equal(isAllowedOrigin(undefined, "localhost:3000", "http:", configured), true);
  assert.equal(isAllowedOrigin("http://localhost:3000", "localhost:3000", "http:", configured), true);
  assert.equal(isAllowedOrigin("https://api.example.com", "localhost:3000", "http:", configured), true);
  assert.equal(isAllowedOrigin("https://evil.example", "localhost:3000", "http:", configured), false);
  assert.equal(isAllowedOrigin("null", "localhost:3000", "http:", configured), false);
});
