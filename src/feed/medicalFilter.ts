import type { ArticleResponse } from "../api/types.js";
import { medicalTermMatches, type MedicalTermIndex } from "./medicalTermIndex.js";

type MedicalArticleMetadata = Pick<
  ArticleResponse,
  "title" | "summary" | "tags" | "metaTags" | "keywords"
>;

const NON_MEDICAL_TOPICS = [
  "business", "crime", "education", "entertainment", "finance", "marketing",
  "politics", "sports", "technology",
];

/** Relevance confidence from database-backed medical phrases in article metadata. */
export function scoreMedicalArticle(article: MedicalArticleMetadata, index: MedicalTermIndex): number {
  const topicTerms = [ ...article.tags, ...article.metaTags, ...article.keywords ].join(" ").toLocaleLowerCase();
  if (NON_MEDICAL_TOPICS.some((topic) => topicTerms.includes(topic))) return 0;

  const metadata = [article.title, article.summary, ...article.tags, ...article.metaTags, ...article.keywords].join(" ");
  const matches = medicalTermMatches(metadata, index);
  let score = 0;
  for (const term of matches) score = Math.max(score, index.weightByTerm.get(term) ?? 0);
  return score;
}

/** Fail-closed filter for mixed-topic feeds; only inspect article metadata, not body mentions. */
export function isMedicalArticle(article: MedicalArticleMetadata, index: MedicalTermIndex, threshold = 0.3): boolean {
  return scoreMedicalArticle(article, index) >= threshold;
}
