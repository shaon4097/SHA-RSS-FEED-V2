import type { ArticleResponse } from "../api/types.js";
import { calculateNonMedicalPenalty } from "./nonMedicalSignals.js";
import { medicalTermMatches, type MedicalTermIndex } from "./medicalTermIndex.js";

type MedicalArticleMetadata = Pick<
  ArticleResponse,
  "title" | "summary" | "tags" | "metaTags" | "keywords"
>;

/** Relevance confidence from database-backed medical phrases in article metadata. */
export function scoreMedicalArticle(article: MedicalArticleMetadata, index: MedicalTermIndex): number {
  const metadata = [article.title, article.summary, ...article.tags, ...article.metaTags, ...article.keywords].join(" ");
  const matches = medicalTermMatches(metadata, index);
  let score = 0;
  for (const term of matches) score = Math.max(score, index.weightByTerm.get(term) ?? 0);
  return score * (1 - calculateNonMedicalPenalty(article));
}

/** Filter mixed-topic feeds by medical metadata confidence with a soft off-topic penalty. */
export function isMedicalArticle(article: MedicalArticleMetadata, index: MedicalTermIndex, threshold = 0.3): boolean {
  return scoreMedicalArticle(article, index) >= threshold;
}
