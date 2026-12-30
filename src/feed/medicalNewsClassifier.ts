import type { MedicalNewsCategory, MedicalNewsClassification, MedicalNewsDecision } from "../api/types.js";
import { settings } from "../config/settings.js";
import type { MedicalConceptCategory, MedicalTermIndex } from "./medicalTermIndex.js";
import { MedicalPhraseMatcher } from "./phraseMatcher.js";

interface ClassifierFeatures {
  readonly bm25: number;
  readonly context: number;
  readonly evidence: number;
  readonly candidateStrength: number;
  readonly terms: ReadonlySet<string>;
}

interface ClassifiableArticle {
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly metaTags: readonly string[];
  readonly keywords: readonly string[];
}

const RESEARCH_CATEGORIES = new Set<MedicalConceptCategory>([
  "clinical-trials",
  "medical-research",
  "diagnostics",
  "drugs-pharmaceuticals",
  "public-health",
  "healthcare-technology",
  "medical-devices",
  "epidemiology",
]);
const PERSONAL_HEALTH_MATCHER = new MedicalPhraseMatcher([
  "reveals diagnosis",
  "revealed diagnosis",
  "shares diagnosis",
  "opens up about",
  "battles cancer",
  "battling cancer",
  "personal health journey",
  "health update",
  "hospitalized after",
  "hospitalised after",
  "recovering from illness",
]);
const CELEBRITY_MATCHER = new MedicalPhraseMatcher([
  "actor",
  "actress",
  "singer",
  "celebrity",
  "influencer",
  "reality tv star",
  "film star",
  "pop star",
]);
const ENTERTAINMENT_MATCHER = new MedicalPhraseMatcher([
  "entertainment",
  "gossip",
  "showbiz",
  "red carpet",
  "celebrity",
  "actor",
  "actress",
  "singer",
  "influencer",
]);
const RESEARCH_INTENT_MATCHER = new MedicalPhraseMatcher([
  "clinical trial",
  "researchers",
  "research study",
  "drug development",
  "treatment development",
  "medical innovation",
  "public health policy",
  "disease prevention",
  "diagnostic test",
]);

function isResearchCategory(category: MedicalConceptCategory): boolean {
  return RESEARCH_CATEGORIES.has(category);
}

function resolveCategory(
  categories: ReadonlySet<MedicalConceptCategory>,
  celebrityPersonalHealth: boolean,
  entertainment: boolean,
  intent: number,
): MedicalNewsCategory {
  if (celebrityPersonalHealth) return "celebrity-health-news";
  if (entertainment && intent < 0.45) return "entertainment-news";
  if (categories.has("clinical-trials") || categories.has("medical-research")) return "clinical-research";
  if (categories.has("drugs-pharmaceuticals")) return "pharmaceutical-news";
  if (categories.has("public-health") || categories.has("epidemiology")) return "public-health-news";
  if (categories.has("healthcare-technology") || categories.has("medical-devices")) return "healthcare-technology";
  if (intent >= 0.55) return "genuine-medical-news";
  if (intent > 0) return "ambiguous-medical-news";
  return "general-news";
}

/** Provides transparent, rule-based decisions; this is not a trained or calibrated classifier. */
export function classifyMedicalNews(
  article: ClassifiableArticle,
  features: ClassifierFeatures,
  medicalTerms: MedicalTermIndex,
): MedicalNewsClassification {
  const text = [
    article.title,
    article.summary,
    article.body,
    ...article.tags,
    ...article.metaTags,
    ...article.keywords,
  ].join(" ");
  const matchedCategories = new Set<MedicalConceptCategory>();
  for (const term of features.terms) {
    const category = medicalTerms.conceptByCanonical.get(term)?.category;
    if (category) matchedCategories.add(category);
  }
  const researchCategories = new Set([...matchedCategories].filter(isResearchCategory));
  const hasResearchIntent = RESEARCH_INTENT_MATCHER.matches(text).size > 0;
  const categorySupport = Math.min(1, researchCategories.size / 2);
  const medicalIntent = Math.max(
    features.context,
    categorySupport,
    hasResearchIntent ? 0.75 : 0,
  );
  const celebrityPersonalHealth =
    CELEBRITY_MATCHER.matches(text).size > 0 && PERSONAL_HEALTH_MATCHER.matches(text).size > 0;
  const entertainment = ENTERTAINMENT_MATCHER.matches(text).size > 0;
  const corroboratingSignals = features.bm25 * 0.15
    + features.context * 0.30
    + features.evidence * 0.25
    + categorySupport * 0.15
    + (hasResearchIntent ? 0.15 : 0);
  const score = Math.round(Math.max(0, Math.min(100,
    features.candidateStrength * 50
      + corroboratingSignals * 50
      - (celebrityPersonalHealth ? 55 : entertainment && medicalIntent < 0.45 ? 20 : 0),
  )));
  const decision: MedicalNewsDecision = celebrityPersonalHealth && features.evidence < 0.5
    ? "reject"
    : score >= settings.classification.acceptThreshold
      ? "accept"
      : score >= settings.classification.reviewThreshold
        ? "review"
        : "reject";

  return {
    score,
    decision,
    category: resolveCategory(
      researchCategories,
      celebrityPersonalHealth,
      entertainment,
      medicalIntent || (matchedCategories.size > 0 ? 0.1 : 0),
    ),
    signals: {
      medicalIntent,
      researchEvidence: features.evidence,
      celebrityPersonalHealth,
      entertainment,
    },
  };
}
