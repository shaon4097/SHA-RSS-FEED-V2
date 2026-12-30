import type { ArticleResponse } from "../api/types.js";
import { classifyMedicalTerm } from "./termMetadata.js";

const MEDICAL_TERMS = [
  "health", "healthcare", "health-care", "medical", "medicine", "medicinal",
  "clinical", "patient", "hospital", "doctor", "physician", "nursing",
  "disease", "disorder", "symptom", "diagnosis", "treatment", "therapy",
  "therapeutic", "surgery", "surgical", "drug", "pharma", "pharmaceutical",
  "medication", "vaccine", "vaccination", "immunization", "virus", "viral",
  "infection", "infectious", "outbreak", "epidemic", "pandemic",
  "cancer", "oncology", "tumor", "cardiology", "cardiac", "cardiovascular",
  "diabetes", "asthma", "allergy", "alzheimer", "stroke", "neurological",
  "mental health", "depression", "anxiety", "public health", "nutrition",
  "nutritional", "dietitian", "well-being", "wellbeing",
  "measles", "nipah", "fabry disease", "spinal cord injury", "aortic valve",
  "insulin", "rehabilitation", "cardiac rehabilitation", "immunotherapy",
];

const NON_ENGLISH_MEDICAL_TERMS = [
  "健康", "医疗", "医学", "疾病", "医院", "医生", "药物", "疫苗", "临床", "治疗",
  "卫生", "स्वास्थ्य", "चिकित्सा", "बीमारी", "रोग", "इलाज", "दवा", "अस्पताल", "डॉक्टर", "टीका",
];

const MEDICAL_TERM_PATTERN = new RegExp(
  `(?:^|[^a-z0-9])(${MEDICAL_TERMS.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?:$|[^a-z0-9])`,
  "giu",
);

type MedicalArticleMetadata = Pick<
  ArticleResponse,
  "title" | "summary" | "tags" | "metaTags" | "keywords"
>;

/** Relevance confidence from medical phrases in article metadata. */
export function scoreMedicalArticle(article: MedicalArticleMetadata): number {
  const metadata = [article.title, article.summary, ...article.tags, ...article.metaTags, ...article.keywords]
    .join(" ")
    .normalize("NFKC");
  const nonMedicalTopics = new Set([
    "business", "crime", "education", "entertainment", "finance", "marketing",
    "politics", "sports", "technology",
  ]);
  const topicTerms = [...article.tags, ...article.metaTags, ...article.keywords]
    .join(" ")
    .normalize("NFKC")
    .toLocaleLowerCase();
  const onlyNonMedicalTopic = [...nonMedicalTopics].some((topic) => topicTerms.includes(topic));
  if (onlyNonMedicalTopic) return 0;
  let score = 0;
  for (const match of metadata.matchAll(MEDICAL_TERM_PATTERN)) {
    const term = match[1];
    if (term) score = Math.max(score, classifyMedicalTerm(term).weight);
  }
  if (NON_ENGLISH_MEDICAL_TERMS.some((term) => metadata.includes(term))) score = 1;
  return score;
}

/** Fail-closed filter for mixed-topic feeds; only inspect article metadata, not body mentions. */
export function isMedicalArticle(article: MedicalArticleMetadata, threshold = 0.3): boolean {
  return scoreMedicalArticle(article) >= threshold;
}
