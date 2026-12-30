import type { ArticleResponse } from "../api/types.js";
import { settings } from "../config/settings.js";
import { MedicalPhraseMatcher } from "./phraseMatcher.js";

const NON_MEDICAL_TOPIC_MATCHER = new MedicalPhraseMatcher(settings.ranking.nonMedicalTopicTerms);
const CONTEXT_MATCHERS = settings.ranking.contextSignalGroups.map(
  ([, terms]) => new MedicalPhraseMatcher(terms),
);

/** Return the configured soft penalty when structured topic signals indicate off-topic content. */
export function calculateNonMedicalPenalty(
  article: Pick<ArticleResponse, "title" | "summary" | "tags" | "metaTags" | "keywords">,
): number {
  const topicText = [article.title, ...article.tags, ...article.metaTags, ...article.keywords].join(" ");
  const contextText = [article.title, article.summary, ...article.tags, ...article.metaTags, ...article.keywords].join(" ");
  if (NON_MEDICAL_TOPIC_MATCHER.matches(topicText).size === 0) return 0;
  const contextGroups = CONTEXT_MATCHERS.filter((matcher) => matcher.matches(contextText).size > 0).length;
  const contextSupport = CONTEXT_MATCHERS.length === 0 ? 0 : contextGroups / CONTEXT_MATCHERS.length;
  return settings.ranking.nonMedicalTopicPenalty * (1 - contextSupport);
}
