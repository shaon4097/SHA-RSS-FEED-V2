// API shapes shared by the server (server.ts, src/db) and the browser front end (app.ts). Types only.

import type { FeedFormat, NewsItem } from "../parser/types.js";

export type { FeedFormat };
export type { ApiErrorResponse } from "../core/errors.js";

export type FeedSource = "default" | "user";

/** GET /api/feeds */
export interface FeedListItem {
  id: string;
  name: string;
  source: FeedSource;
  format: FeedFormat | null;
  updated_at: string | null;
  topic: string;
  metadata: Record<string, string>;
  count: number;
}

export interface ArticleResponse extends Omit<NewsItem, "guid" | "ts"> {
  id: number;
  hits: number;
  feedName?: string;
}

export type MedicalNewsDecision = "accept" | "review" | "reject";
export type MedicalNewsCategory =
  | "clinical-research"
  | "pharmaceutical-news"
  | "public-health-news"
  | "healthcare-technology"
  | "genuine-medical-news"
  | "celebrity-health-news"
  | "entertainment-news"
  | "general-news"
  | "ambiguous-medical-news";

export interface MedicalNewsClassification {
  readonly score: number;
  readonly decision: MedicalNewsDecision;
  readonly category: MedicalNewsCategory;
  readonly signals: {
    readonly medicalIntent: number;
    readonly researchEvidence: number;
    readonly celebrityPersonalHealth: boolean;
    readonly entertainment: boolean;
  };
}

export interface RankedArticleResponse extends ArticleResponse {
  feedName: string;
  score: number;
  classification: MedicalNewsClassification;
  scoreBreakdown: {
    relevancy: number;
    clinicalBm25: number;
    context: number;
    evidence: number;
    nonMedicalPenalty: number;
    novelty: number;
    timeRelevancy: number;
    pageRank: number;
    systemPreference: number;
    userPreference: number;
  };
}

/** GET /api/feeds/:id/articles and POST /api/feeds/:id/refresh */
export interface FeedArticlesResponse {
  format: FeedFormat | null;
  updated_at: string | null;
  articles: ArticleResponse[];
}

/** POST /api/feeds */
export interface AddFeedResponse {
  id: string;
  warning?: string;
}

export interface FeedPreviewResponse {
  readonly title: string;
  readonly url: string;
  readonly format: FeedFormat;
  readonly itemCount: number;
  readonly items: readonly {
    readonly title: string;
    readonly link: string;
    readonly date: string;
  }[];
}

/** DELETE /api/feeds/:id */
export interface DeleteFeedResponse {
  ok: true;
}
