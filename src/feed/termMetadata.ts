import { normalizeMedicalText } from "./phraseMatcher.js";
import { settings } from "../config/settings.js";

export const MEDICAL_TERM_CATEGORIES = [
  "disease",
  "drug",
  "procedure",
  "symptom",
  "anatomy",
  "public-health",
  "diagnostic",
  "nutrition",
  "clinical-trial",
  "medical-research",
  "healthcare-technology",
  "medical-device",
  "epidemiology",
  "medical-organization",
  "general",
] as const;

export type MedicalTermCategory = typeof MEDICAL_TERM_CATEGORIES[number];

const GENERIC_TERMS = new Set([
  "health", "healthcare", "health care", "medical", "medicine", "medicinal",
  "clinical", "patient", "hospital", "doctor", "physician", "nursing",
  "public health", "healthcare system", "health service", "health services",
  "well-being", "wellbeing", "healthcare provider",
]);

const CATEGORY_TERMS: ReadonlyArray<readonly [MedicalTermCategory, readonly string[]]> = [
  ["disease", ["disease", "disorder", "syndrome", "cancer", "tumor", "infection", "virus", "bacteria", "diabetes", "asthma", "arthritis", "stroke", "cardiac", "neurological"]],
  ["drug", ["drug", "medicine", "medication", "pharmaceutical", "antibiotic", "antibody", "antiviral", "vaccine", "anticoagulant", "insulin", "therapy"]],
  ["procedure", ["surgery", "surgical", "procedure", "operation", "transplant", "therapy", "treatment", "rehabilitation", "biopsy"]],
  ["symptom", ["symptom", "pain", "fever", "cough", "nausea", "fatigue", "headache", "bleeding", "dizziness"]],
  ["anatomy", ["heart", "brain", "lung", "kidney", "liver", "blood", "artery", "vein", "tissue", "bone", "cell", "organ"]],
  ["clinical-trial", ["clinical trial", "randomized controlled trial", "phase 1 trial", "phase 2 trial", "phase 3 trial", "phase 4 trial"]],
  ["medical-organization", ["medical organization", "research institution", "health department", "health agency", "hospital"]],
  ["medical-research", ["medical research", "research study", "clinical research", "clinical study", "research"]],
  ["medical-device", ["medical device", "implant", "prosthesis", "diagnostic device", "medical monitor"]],
  ["healthcare-technology", ["healthcare technology", "digital health", "telemedicine", "telehealth", "electronic health record", "health information technology"]],
  ["epidemiology", ["epidemiology", "incidence", "prevalence", "disease surveillance"]],
  ["public-health", ["public health", "epidemic", "pandemic", "outbreak", "vaccination", "immunization", "prevention", "screening"]],
  ["diagnostic", ["diagnosis", "test", "imaging", "scan", "biopsy", "laboratory", "screening", "assay"]],
  ["nutrition", ["nutrition", "nutritional", "diet", "dietitian", "vitamin", "mineral", "calorie", "obesity"]],
];

export interface MedicalTermMetadata {
  readonly category: MedicalTermCategory;
  readonly specificity: "generic" | "specific";
  readonly weight: number;
}

export function classifyMedicalTerm(raw: string): MedicalTermMetadata {
  const term = normalizeMedicalText(raw);
  if (!term) return { category: "general", specificity: "generic", weight: settings.ranking.termWeights.generic };

  const generic = GENERIC_TERMS.has(term) || term.split(" ").length === 1 && (
    ["health", "medical", "medicine", "clinical", "patient", "hospital", "doctor", "physician", "nursing"].includes(term)
  );

  let category: MedicalTermCategory = "general";
  for (const [candidate, markers] of CATEGORY_TERMS) {
    if (markers.some((marker) => term === marker || term.includes(marker))) {
      category = candidate;
      break;
    }
  }

  const categoryWeight = settings.ranking.termWeights.category[category];
  const weight = generic ? settings.ranking.termWeights.generic : categoryWeight;
  return { category, specificity: generic ? "generic" : "specific", weight };
}
