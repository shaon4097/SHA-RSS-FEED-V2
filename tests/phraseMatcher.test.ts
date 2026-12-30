import test from "node:test";
import assert from "node:assert/strict";
import { MedicalPhraseMatcher, normalizeMedicalText } from "../src/feed/phraseMatcher.js";

test("medical phrase matcher finds phrases and hyphen/underscore variants", () => {
  const matcher = new MedicalPhraseMatcher([
    "blood pressure",
    "heart disease",
    "type 2 diabetes",
  ]);

  assert.deepEqual([...matcher.matches("Blood-pressure is elevated.")], ["blood pressure"]);
  assert.deepEqual([...matcher.matches("A heart_disease diagnosis.")], ["heart disease"]);
  assert.deepEqual([...matcher.matches("The patient has type 2 diabetes.")], ["type 2 diabetes"]);
});

test("medical phrase matcher uses word boundaries", () => {
  const matcher = new MedicalPhraseMatcher(["anemia"]);
  assert.equal(matcher.matches("iron deficiency anemia").has("anemia"), true);
  assert.equal(matcher.matches("hyperanemia").has("anemia"), false);
});

test("medical text normalization is NFKC and whitespace normalized", () => {
  assert.equal(normalizeMedicalText("  Heart__Disease  "), "heart disease");
});
