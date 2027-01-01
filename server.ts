/**
 * RSS Feed Reader backend: HTTP routes only.
 * Parsing lives in src/parser, refreshing in src/feed (Symlab FSM machines), SQL in src/db.
 *
 * No try/catch anywhere: every route handler answers a Result<Reply, AppError>, and one
 * function, respond(), turns that into the HTTP response.
 */

import * as crypto from "node:crypto";
import * as dns from "node:dns";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as http from "node:http";
import * as path from "node:path";
import { TLSSocket } from "node:tls";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddFeedResponse, DeleteFeedResponse, FeedArticlesResponse, FeedPreviewResponse } from "./src/api/types.js";
import { background, capture, settle } from "./src/core/capture.js";
import { type ApiErrorResponse, appError, type AppError } from "./src/core/errors.js";
import { isRecord } from "./src/core/guards.js";
import { err, ok, type Result } from "./src/core/result.js";
import { settings } from "./src/config/settings.js";
import {
  countArticles, getArticleForClassification, incrementArticleHits, listArticles, listArticlesByTag, listArticlesNeedingMetaTags,
  listMixedMedicalArticles, saveArticleMetaTags, saveRefresh, type ArticleSort,
} from "./src/db/articleRepo.js";
import { openDb } from "./src/db/database.js";
import {
  deleteFeed, feedIdsByPriority, feedSource, findFeedId, getFeed, insertUserFeed, listFeeds,
  recordFeedFailure, recordFeedSuccess,
} from "./src/db/feedRepo.js";
import type { Db } from "./src/db/sql.js";
import { fetchArticlePageMetadata } from "./src/feed/articleMeta.js";
import { fetchText } from "./src/feed/httpClient.js";
import { discoverFeedsFromRegistry } from "./src/feed/automaticDiscovery.js";
import { commonFeedLinks, findFeedLinks } from "./src/feed/discover.js";
import { isHtmlPage } from "./src/feed/loader.js";
import { normalize, parseFeed } from "./src/parser.js";
import { bootstrapMedicalTermsJson, generateMedicalTermsJson } from "./src/feed/medicalTermsJson.js";
import { meshSparqlUrl, syncMeshTerms } from "./src/feed/meshTerminologySync.js";
import { syncSnomedMappings } from "./src/feed/snomedMappingSync.js";
import { syncIcd11Mappings } from "./src/feed/icd11MappingSync.js";
import { fetchIcd11AccessToken, searchIcd11Term } from "./src/feed/whoIcdApi.js";
import { publicGet } from "./src/feed/publicGet.js";
import { startPoller } from "./src/feed/poller.js";
import { eachLimited } from "./src/feed/pool.js";
import { rankMedicalArticles } from "./src/feed/ranking.js";
import {
  saveClassificationSample,
  tuneMedicalFilterThresholdFromFeedback,
} from "./src/feed/classificationCorpus.js";
import { scoreMedicalArticle } from "./src/feed/medicalFilter.js";
import { loadMedicalTermIndex } from "./src/feed/medicalTermIndex.js";
import { getMedicalFilterThreshold } from "./src/feed/relevanceThreshold.js";
import { createRefresher, type Refresher } from "./src/feed/refresher.js";
import { refreshRound } from "./src/feed/rounds.js";
import { isAllowedOrigin, parseAllowedOrigins } from "./src/server/origins.js";

// Prefer IPv4 to avoid environments where IPv6 DNS answers are unreachable.
dns.setDefaultResultOrder("ipv4first");

const PORT = Number(process.env["PORT"] ?? settings.server.defaultPort);
const HOST = process.env["HOST"]?.trim() || "127.0.0.1";
// The project root, for both `tsx server.ts` and the compiled dist-server/server.js.
const PROJECT_DIR = existsSync(path.join(import.meta.dirname, "feeds.json"))
  ? import.meta.dirname
  : path.resolve(import.meta.dirname, "..");
const configuredSnomedFile = process.env["SNOMED_RF2_DESCRIPTION_FILE"]?.trim() ?? "";
const SNOMED_RF2_DESCRIPTION_FILE = configuredSnomedFile ? path.resolve(PROJECT_DIR, configuredSnomedFile) : "";
const WHO_ICD_CLIENT_ID = process.env["WHO_ICD_CLIENT_ID"]?.trim() ?? "";
const WHO_ICD_CLIENT_SECRET = process.env["WHO_ICD_CLIENT_SECRET"]?.trim() ?? "";

// -------------------- replies --------------------

/** What a route answers: JSON, or a static file. */
type Reply =
  | { readonly kind: "json"; readonly status: number; readonly body: unknown }
  | { readonly kind: "file"; readonly contentType: string; readonly contents: Buffer }
  | { readonly kind: "empty"; readonly status: number };

const json = (body: unknown, status = 200): Reply => ({ kind: "json", status, body });

/** Writes a Result to the response: the one place errors become HTTP. */
function respond(res: ServerResponse, result: Result<Reply, AppError>): void {
  if (!result.ok) {
    if (result.error.code === "INTERNAL_ERROR" || result.error.code === "DB_ERROR") console.error("[server]", result.error.message);
    const body: ApiErrorResponse = { code: result.error.code, error: result.error.message };
    writeReply(res, json(body, result.error.status));
    return;
  }
  writeReply(res, result.value);
}

function writeReply(res: ServerResponse, reply: Reply): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  switch (reply.kind) {
    case "json":
      res.writeHead(reply.status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(reply.body));
      return;
    case "file":
      res.writeHead(200, { "Content-Type": reply.contentType, "Cache-Control": "no-cache" });
      res.end(reply.contents);
      return;
    case "empty":
      res.writeHead(reply.status);
      res.end();
      return;
  }
}

// -------------------- request reading --------------------

/** Collects the body (with a size limit) and parses it as JSON. Never rejects. */
async function readJson(req: IncomingMessage): Promise<Result<unknown, AppError>> {
  const contentType = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (contentType !== "application/json" && !/^application\/[\w.+-]+\+json$/.test(contentType)) {
    req.resume();
    return err(appError("BAD_REQUEST", "Content-Type must be application/json.", { status: 415 }));
  }
  const text = await new Promise<Result<string, AppError>>((resolve) => {
    let body = "";
    let bytes = 0;
    let settled = false;
    const finish = (result: Result<string, AppError>): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > settings.server.maxRequestBytes) {
        finish(err(appError("REQUEST_TOO_LARGE", "Request body too large.")));
        req.resume();
        return;
      }
      body += chunk.toString("utf8");
    });
    req.on("end", () => finish(ok(body)));
    req.on("error", (error: Error) => finish(err(appError("BAD_REQUEST", `Request failed: ${error.message}`))));
  });
  if (!text.ok) return text;
  const parsed = await capture("BAD_REQUEST", "Bad request body", (): unknown => JSON.parse(text.value || "{}"));
  return parsed;
}

/** Validates the add-feed request and only accepts absolute HTTP(S) URLs. */
function parseFeedUrl(payload: unknown): Result<URL, AppError> {
  const raw = isRecord(payload) ? payload["url"] : undefined;
  if (typeof raw !== "string" || raw.length > 2048) {
    return err(appError("INVALID_URL", "Feed URL must be text no longer than 2,048 characters."));
  }
  const url = typeof raw === "string" ? URL.parse(raw) : null;
  if (!url) return err(appError("INVALID_URL", "That is not a valid URL."));
  if (url.username || url.password) return err(appError("INVALID_URL", "Feed URLs must not contain login credentials."));
  return /^https?:$/.test(url.protocol) ? ok(url) : err(appError("INVALID_URL", "Only http and https links work."));
}

function sortOf(req: IncomingMessage): ArticleSort {
  const requested = new URL(req.url ?? "/", "http://localhost").searchParams.get("sort");
  return requested === "date" || requested === "hits" ? requested : "hot";
}

// -------------------- the app --------------------

interface App {
  readonly db: Db;
  readonly refresher: Refresher;
  readonly metaInFlight: Set<string>;
  readonly allowedOrigins: ReadonlySet<string>;
}

/** Refreshes one feed, then (without waiting) looks up webpage metadata for a few new articles. */
async function refresh(app: App, id: string): Promise<Result<number, AppError>> {
  if (id === "medical-terms-dataset") {
    return countArticles(app.db, id);
  }
  const result = await app.refresher.refresh(id);
  if (result.ok) {
    await recordFeedSuccess(app.db, id);
    background("meta-tags", () => enrichArticleMetaTags(app, id));
  } else {
    await recordFeedFailure(app.db, id, result.error.message);
  }
  return result;
}

/** Fills in tags/images from article pages, two at a time. Never rejects. */
async function enrichArticleMetaTags(app: App, feedId: string): Promise<void> {
  if (app.metaInFlight.has(feedId)) return;
  app.metaInFlight.add(feedId);
  const { retryAfterMs, maxArticlesPerRefresh, concurrency } = settings.articleMeta;
  const targets = await listArticlesNeedingMetaTags(app.db, feedId, Date.now(), retryAfterMs, maxArticlesPerRefresh);
  if (!targets.ok) console.warn("[meta-tags]", feedId, targets.error.message);
  await eachLimited(targets.ok ? targets.value : [], concurrency, async (target) => {
    const page = await fetchArticlePageMetadata(target.link);
    if (!page.ok) console.warn("[meta-tags]", target.link, page.error.code, "-", page.error.message);
    const savedMeta = await saveArticleMetaTags(app.db, target.id, page.ok ? page.value.tags : [], Date.now(), page.ok ? page.value.image : "");
    if (!savedMeta.ok) console.warn("[meta-tags]", savedMeta.error.message);
  });
  app.metaInFlight.delete(feedId);
}

/** One polling round: every feed by priority, one at a time. */
async function refreshAll(app: App): Promise<void> {
  await refreshRound(await feedIdsByPriority(app.db), (id) => refresh(app, id));
  background("mesh-terminology-sync", async () => {
    const sync = await syncMeshTerms(app.db, {
      fetchPage: (offset, limit) => publicGet(meshSparqlUrl(offset, limit), {
        userAgent: settings.http.userAgent,
        accept: "application/sparql-results+json, application/json",
        timeoutMs: settings.terminology.requestTimeoutMs,
        maxBytes: settings.terminology.maxResponseBytes,
        maxRedirects: 2,
        gzip: true,
      }),
    });
    if (!sync.ok) {
      console.error("[mesh-terminology-sync]", sync.error.message);
    } else if (!sync.value.skipped) {
      console.log(`[mesh-terminology-sync] synchronized ${sync.value.termCount} terms from NLM MeSH RDF`);
    }
    if (SNOMED_RF2_DESCRIPTION_FILE) {
      const snomed = await syncSnomedMappings(app.db, SNOMED_RF2_DESCRIPTION_FILE);
      if (!snomed.ok) {
        console.error("[snomed-mapping-sync]", snomed.error.message);
      } else if (!snomed.value.skipped) {
        console.log(`[snomed-mapping-sync] mapped ${snomed.value.mappingCount} existing terms`);
      }
    }
    if (WHO_ICD_CLIENT_ID && WHO_ICD_CLIENT_SECRET) {
      const icd = await syncIcd11Mappings(app.db, {
        getAccessToken: () => fetchIcd11AccessToken(WHO_ICD_CLIENT_ID, WHO_ICD_CLIENT_SECRET),
        searchTerm: (token, term) => searchIcd11Term(token, term),
      });
      if (!icd.ok) {
        console.error("[icd11-mapping-sync]", icd.error.message);
      } else if (!icd.value.skipped) {
        console.log(`[icd11-mapping-sync] mapped ${icd.value.mappedCount} terms; cycle ${icd.value.complete ? "complete" : "continues"}`);
      }
    }
    const exported = await generateMedicalTermsJson(app.db, path.join(PROJECT_DIR, "medical-terms.json"));
    if (!exported.ok) console.error("[medical-terms-json]", exported.error.message);
  });
  background("feed-discovery", async () => {
    const discovery = await discoverFeedsFromRegistry(app.db, {
      fetchHomepage: (url) => publicGet(url, {
        userAgent: settings.http.userAgent,
        accept: "text/html,application/xhtml+xml",
        timeoutMs: settings.articleMeta.timeoutMs,
        maxBytes: settings.articleMeta.maxBytes,
        maxRedirects: 2,
        gzip: false,
        enough: (text) => /<\/head\s*>/i.test(text),
      }),
      fetchFeed: fetchText,
    });
    if (!discovery.ok) {
      console.error("[feed-discovery]", discovery.error.message);
      return;
    }
    if (discovery.value.addedFeeds > 0) {
      console.log(`[feed-discovery] added ${discovery.value.addedFeeds} verified feeds`);
    }
    for (const failure of discovery.value.failures) console.warn("[feed-discovery]", failure);
  });
}

// -------------------- routes --------------------

/** Adds a user feed, generates a stable short ID, and performs its first refresh. */
async function addFeed(app: App, req: IncomingMessage): Promise<Result<Reply, AppError>> {
  const body = await readJson(req);
  if (!body.ok) return body;
  const url = parseFeedUrl(body.value);
  if (!url.ok) return url;

  // The hash is only a deterministic database ID for a URL, not an authentication mechanism.
  const id = "u-" + crypto.createHash("sha256").update(url.value.href).digest("hex").slice(0, 20);
  const existing = await findFeedId(app.db, id, url.value.href);
  if (!existing.ok) return existing;
  if (existing.value) return ok(json({ id: existing.value } satisfies AddFeedResponse));

  const inserted = await insertUserFeed(app.db, id, url.value.hostname, url.value.href);
  if (!inserted.ok) return inserted;
  const refreshed = await refresh(app, id);
  if (!refreshed.ok && refreshed.error.retryable) {
    // Temporary network failure: keep the URL for future retries.
    return ok(json({ id, warning: refreshed.error.message } satisfies AddFeedResponse));
  }
  if (!refreshed.ok) {
    await app.refresher.forget(id);
    const removed = await deleteFeed(app.db, id);
    return removed.ok ? refreshed : removed;
  }
  return ok(json({ id } satisfies AddFeedResponse));
}

/** Reads a feed and returns direct article links without saving it. */
async function previewFeed(_app: App, req: IncomingMessage): Promise<Result<Reply, AppError>> {
  const body = await readJson(req);
  if (!body.ok) return body;
  const url = parseFeedUrl(body.value);
  if (!url.ok) return url;

  const original = await fetchText(url.value.href);
  if (!original.ok) return original;
  let feedUrl = url.value.href;
  let parsed = parseFeed(original.value);
  let lastError: AppError = appError("FEED_NOT_FOUND", "This page does not advertise a readable RSS or Atom feed.");

  if (!parsed.ok && isHtmlPage(original.value)) {
    const candidates = [...new Set([...findFeedLinks(original.value, feedUrl), ...commonFeedLinks(feedUrl)])].slice(0, 8);
    for (const candidate of candidates) {
      const fetched = await fetchText(candidate);
      if (!fetched.ok) {
        lastError = fetched.error;
        continue;
      }
      const candidateFeed = parseFeed(fetched.value);
      if (candidateFeed.ok) {
        feedUrl = candidate;
        parsed = candidateFeed;
        break;
      }
      lastError = appError(
        candidateFeed.error.code === "UNSUPPORTED_FORMAT" ? "UNSUPPORTED_FORMAT" : "INVALID_XML",
        `Could not read the advertised feed XML: ${candidateFeed.error.message}`,
      );
    }
    if (!parsed.ok) return err(lastError);
  }

  if (!parsed.ok) {
    const code = parsed.error.code === "UNSUPPORTED_FORMAT" ? "UNSUPPORTED_FORMAT" : "INVALID_XML";
    return err(appError(code, `The URL responded, but its feed XML could not be read: ${parsed.error.message}`));
  }

  const articles = parsed.value.items
    .map((item) => normalize(item, parsed.value.format, feedUrl))
    .filter((item) => item.link);
  const response: FeedPreviewResponse = {
    title: parsed.value.title || url.value.hostname,
    url: feedUrl,
    format: parsed.value.format,
    itemCount: articles.length,
    items: articles.slice(0, 8).map((article) => ({
      title: article.title || article.link,
      link: article.link,
      date: article.date,
    })),
  };
  return ok(json(response));
}

/** Removes a user-added feed only; bundled/default feeds cannot be deleted from this endpoint. */
async function removeFeed(app: App, id: string): Promise<Result<Reply, AppError>> {
  const source = await feedSource(app.db, id);
  if (!source.ok) return source;
  if (source.value !== "user") return err(appError("BAD_REQUEST", "Only feeds you added can be removed."));
  await app.refresher.forget(id);
  const removed = await deleteFeed(app.db, id);
  return removed.ok ? ok(json({ ok: true } satisfies DeleteFeedResponse)) : removed;
}

/** Recent articles of one feed. POST refreshes first; GET refreshes only if the feed has none saved. */
async function feedArticles(app: App, req: IncomingMessage, id: string, forceRefresh: boolean): Promise<Result<Reply, AppError>> {
  const known = await getFeed(app.db, id);
  if (!known.ok) return known;
  if (!known.value) return err(appError("FEED_NOT_FOUND", "Unknown feed."));

  const count = await countArticles(app.db, id);
  if (!count.ok) return count;
  if (forceRefresh || count.value === 0) {
    const refreshed = await refresh(app, id);
    if (!refreshed.ok) return refreshed;
  }
  const feed = await getFeed(app.db, id);
  if (!feed.ok) return feed;
  const articles = await listArticles(app.db, id, sortOf(req));
  if (!articles.ok) return articles;
  return ok(json({
    format: feed.value?.format ?? null,
    updated_at: feed.value?.updated_at ?? null,
    articles: articles.value,
  } satisfies FeedArticlesResponse));
}

async function articlesByTag(app: App, req: IncomingMessage): Promise<Result<Reply, AppError>> {
  const tag = new URL(req.url ?? "/", "http://localhost").searchParams.get("tag")?.trim();
  if (!tag) return err(appError("BAD_REQUEST", "A tag is required."));
  const articles = await listArticlesByTag(app.db, tag, sortOf(req));
  return articles.ok ? ok(json(articles.value)) : articles;
}

async function mixedMedicalArticles(app: App, req: IncomingMessage): Promise<Result<Reply, AppError>> {
  const region = new URL(req.url ?? "/", "http://localhost").searchParams.get("region")?.trim() || null;
  const articles = await listMixedMedicalArticles(app.db, region, sortOf(req));
  return articles.ok ? ok(json(articles.value)) : articles;
}

/** Ranks medical articles for the interests in the POST body (not saved on the server). */
async function rankedArticles(app: App, req: IncomingMessage): Promise<Result<Reply, AppError>> {
  const body = await readJson(req);
  if (!body.ok) return body;
  const interests = isRecord(body.value) ? body.value["interests"] : undefined;
  const regionValue = isRecord(body.value) ? body.value["region"] : undefined;
  if (!Array.isArray(interests) || interests.length > 30
    || !interests.every((item): item is string => typeof item === "string" && item.length <= 60)
    || (regionValue !== undefined && regionValue !== null && (typeof regionValue !== "string" || regionValue.length > 60))) {
    return err(appError("BAD_REQUEST", "Profile interests and region must be short text values."));
  }
  const region = typeof regionValue === "string" ? regionValue.trim() || null : null;
  const ranking = await rankMedicalArticles(app.db, interests, Date.now(), region);
  return ranking.ok ? ok(json(ranking.value)) : ranking;
}

/** Increments the app-local open count used as a popularity signal. */
async function recordArticleView(app: App, id: string): Promise<Result<Reply, AppError>> {
  const articleId = Number(id);
  if (!Number.isSafeInteger(articleId) || articleId <= 0) return err(appError("NOT_FOUND", "Unknown article."));
  const counted = await incrementArticleHits(app.db, articleId);
  if (!counted.ok) return counted;
  return counted.value ? ok(json({ ok: true })) : err(appError("NOT_FOUND", "Unknown article."));
}

async function recordClassificationFeedback(app: App, req: IncomingMessage, id: string): Promise<Result<Reply, AppError>> {
  const articleId = Number(id);
  if (!Number.isSafeInteger(articleId) || articleId <= 0) return err(appError("NOT_FOUND", "Unknown article."));
  const body = await readJson(req);
  if (!body.ok) return body;
  const expected = isRecord(body.value) ? body.value["isMedical"] : undefined;
  if (typeof expected !== "boolean") {
    return err(appError("BAD_REQUEST", "Feedback must include isMedical as a boolean."));
  }
  const article = await getArticleForClassification(app.db, articleId);
  if (!article.ok) return article;
  if (!article.value) return err(appError("NOT_FOUND", "Unknown article."));

  const sampleId = `feedback-${articleId}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const medicalTerms = await loadMedicalTermIndex(app.db);
  if (!medicalTerms.ok) return medicalTerms;
  const score = scoreMedicalArticle(article.value, medicalTerms.value);
  const threshold = await getMedicalFilterThreshold(app.db);
  if (!threshold.ok) return threshold;
  const predicted = score >= threshold.value;
  const saved = await saveClassificationSample(app.db, {
    id: sampleId,
    title: article.value.title,
    summary: article.value.summary,
    tags: article.value.tags,
    metaTags: article.value.metaTags,
    keywords: article.value.keywords,
    expectedMedical: expected,
    predictedMedical: predicted,
    score,
    articleId,
    split: "feedback",
    difficulty: "user-verified",
    rationale: "",
    labelSource: "same-origin-user-feedback",
  });
  if (!saved.ok) return saved;
  const tuning = await tuneMedicalFilterThresholdFromFeedback(app.db);
  return tuning.ok
    ? ok(json({ ok: true, sampleId, predictedMedical: predicted, thresholdTuning: tuning.value }))
    : tuning;
}

// Static files intentionally exposed by the server; all other paths return 404.
const PUBLIC: Readonly<Record<string, string>> = {
  "/index.html": "text/html; charset=utf-8",
  "/style.css": "text/css; charset=utf-8",
  "/dist/app.js": "text/javascript; charset=utf-8",
};

async function serveStatic(pathname: string): Promise<Result<Reply, AppError>> {
  const file = pathname === "/" ? "/index.html" : pathname;
  const contentType = PUBLIC[file];
  if (!contentType) return err(appError("NOT_FOUND", "Not found."));
  const contents = await settle("NOT_FOUND", `Could not read ${file}`, readFile(path.join(PROJECT_DIR, file.slice(1))));
  return contents.ok ? ok({ kind: "file", contentType, contents: contents.value }) : contents;
}

type Handler = (app: App, req: IncomingMessage, id: string) => Promise<Result<Reply, AppError>>;

const routes = new Map<string, Handler>([
  ["GET /api/feeds", async (app) => {
    const feeds = await listFeeds(app.db);
    return feeds.ok ? ok(json(feeds.value)) : feeds;
  }],
  ["POST /api/feeds/preview", (app, req) => previewFeed(app, req)],
  ["POST /api/feeds", (app, req) => addFeed(app, req)],
  ["DELETE /api/feeds/:id", (app, _req, id) => removeFeed(app, id)],
  ["GET /api/feeds/:id/articles", (app, req, id) => feedArticles(app, req, id, false)],
  ["POST /api/feeds/:id/refresh", (app, req, id) => feedArticles(app, req, id, true)],
  ["GET /api/articles/mixed", (app, req) => mixedMedicalArticles(app, req)],
  ["GET /api/articles", (app, req) => articlesByTag(app, req)],
  ["POST /api/articles/ranked", (app, req) => rankedArticles(app, req)],
  ["POST /api/articles/:id/classification-feedback", (app, req, id) => recordClassificationFeedback(app, req, id)],
  ["POST /api/articles/:id/view", (app, _req, id) => recordArticleView(app, id)],
]);

/** Replaces path parameters with route templates and extracts their ID for handler lookup. */
function routePattern(pathname: string): [string, string] {
  if (pathname === "/api/feeds/preview") return [pathname, ""];
  const classificationFeedback = pathname.match(/^\/api\/articles\/(\d+)\/classification-feedback$/);
  if (classificationFeedback?.[1]) return ["/api/articles/:id/classification-feedback", classificationFeedback[1]];
  const articleView = pathname.match(/^\/api\/articles\/(\d+)\/view$/);
  if (articleView?.[1]) return ["/api/articles/:id/view", articleView[1]];
  const m = pathname.match(/^\/api\/feeds\/([\w-]+)(\/articles|\/refresh)?$/);
  return m?.[1] ? [`/api/feeds/:id${m[2] ?? ""}`, m[1]] : [pathname, ""];
}

async function handleRequest(app: App, req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Vary", "Origin");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; " +
      "img-src 'self' https: http: data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'",
  );
  const origin = req.headers.origin;
  const protocol = req.socket instanceof TLSSocket ? "https:" : "http:";
  if (!isAllowedOrigin(origin, req.headers.host, protocol, app.allowedOrigins)) {
    respond(res, err(appError("BAD_REQUEST", "This request origin is not allowed.", { status: 403 })));
    return;
  }
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  if (req.method === "OPTIONS") return writeReply(res, { kind: "empty", status: 204 });

  const pathname = URL.parse(req.url ?? "/", "http://localhost")?.pathname ?? "/";
  const [pattern, id] = routePattern(pathname);
  const handler = routes.get(`${req.method ?? "GET"} ${pattern}`);
  // Last line of defence, still without try: a bug that throws inside a handler becomes
  // INTERNAL_ERROR for this request, and the server goes on.
  const answered = await capture("INTERNAL_ERROR", "An unexpected server error occurred", () =>
    handler ? handler(app, req, id) : serveStatic(pathname));
  respond(res, answered.ok ? answered.value : answered);
}

// -------------------- start --------------------

async function main(): Promise<void> {
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65_535) {
    console.error("[startup] PORT must be an integer from 1 to 65535.");
    process.exitCode = 1;
    return;
  }
  const cors = parseAllowedOrigins(process.env["CORS_ORIGINS"] ?? "");
  if (!cors.ok) {
    console.error("[startup]", cors.error.message);
    process.exitCode = 1;
    return;
  }
  if (!SNOMED_RF2_DESCRIPTION_FILE) {
    console.info("[snomed-mapping-sync] disabled; set SNOMED_RF2_DESCRIPTION_FILE to an authorized RF2 snapshot.");
  }
  if (!WHO_ICD_CLIENT_ID && !WHO_ICD_CLIENT_SECRET) {
    console.info("[icd11-mapping-sync] disabled; set both WHO ICD API client credentials to enable sync.");
  } else if (!WHO_ICD_CLIENT_ID || !WHO_ICD_CLIENT_SECRET) {
    console.error("[icd11-mapping-sync] both WHO_ICD_CLIENT_ID and WHO_ICD_CLIENT_SECRET are required; sync is disabled.");
  }
  const db = await openDb(PROJECT_DIR);
  if (!db.ok) {
    // A broken rss.db or feeds.json at startup is a configuration error: stop instead of running with no feeds.
    console.error("[startup]", db.error.message);
    process.exitCode = 1;
    return;
  }
  const bootstrappedTerms = await bootstrapMedicalTermsJson(db.value, path.join(PROJECT_DIR, "medical-terms.json"));
  if (!bootstrappedTerms.ok) console.error("[medical-terms-json]", bootstrappedTerms.error.message);
  const exportedTerms = await generateMedicalTermsJson(db.value, path.join(PROJECT_DIR, "medical-terms.json"));
  if (!exportedTerms.ok) console.error("[medical-terms-json]", exportedTerms.error.message);
  const app: App = {
    db: db.value,
    refresher: createRefresher({ fetchText, save: (feedId, data) => saveRefresh(db.value, feedId, data), getFeed: (id) => getFeed(db.value, id) }),
    metaInFlight: new Set(),
    allowedOrigins: cors.value,
  };

  const server = http.createServer((req, res) => {
    background("request", () => handleRequest(app, req, res));
  });
  server.requestTimeout = settings.server.requestTimeoutMs;
  server.headersTimeout = settings.server.headersTimeoutMs;
  server.keepAliveTimeout = settings.server.keepAliveTimeoutMs;
  server.on("error", (error: Error) => {
    console.error("[startup]", appError("CONFIG_ERROR", `Could not listen on ${HOST}:${PORT}: ${error.message}`).message);
    process.exitCode = 1;
  });
  server.listen(PORT, HOST, () => {
    console.log(`Open http://localhost:${PORT} (bound to ${HOST})`);
    void startPoller(() => refreshAll(app)).then((poller) => {
      if (!poller.ok) console.error("[poller]", poller.error.message);
    });
  });
}

background("startup", main);
