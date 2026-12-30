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

export interface RankedArticleResponse extends ArticleResponse {
  feedName: string;
  score: number;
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

/** DELETE /api/feeds/:id */
export interface DeleteFeedResponse {
  ok: true;
}
