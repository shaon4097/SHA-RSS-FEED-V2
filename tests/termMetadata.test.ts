import test from "node:test";
import assert from "node:assert/strict";
import { classifyMedicalTerm } from "../src/feed/termMetadata.js";

test("generic medical terms receive a lower specificity weight", () => {
  const health = classifyMedicalTerm("Health");
  const cancer = classifyMedicalTerm("Cancer");

  assert.equal(health.specificity, "generic");
  assert.equal(health.category, "general");
  assert.ok(health.weight < cancer.weight);
  assert.equal(cancer.category, "disease");
  assert.equal(cancer.specificity, "specific");
});

test("terminology categories are classified and normalized", () => {
  assert.equal(classifyMedicalTerm("Heart disease").category, "disease");
  assert.equal(classifyMedicalTerm("Blood-pressure").category, "anatomy");
  assert.equal(classifyMedicalTerm("Insulin therapy").category, "drug");
  assert.equal(classifyMedicalTerm("MRI scan").category, "diagnostic");
  assert.equal(classifyMedicalTerm("Vitamin D").category, "nutrition");
});
