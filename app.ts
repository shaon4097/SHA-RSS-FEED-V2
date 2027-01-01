/*
  Front end main procedure. It does no parsing: the server parses feeds and stores them in SQLite.
  This page reads the feed list and saved articles from the API and draws them.

  Page state machine: src/ui/pageMachine.ts (Symlab FSM).
  API calls return Result<T, AppError>; nothing here throws, and there is no try/catch.
*/

import type { StateMachine } from "@fhr-den/symlab-fsm";
import type {
  AddFeedResponse, ApiErrorResponse, ArticleResponse, DeleteFeedResponse,
  FeedArticlesResponse, FeedFormat, FeedListItem, FeedPreviewResponse, MedicalNewsClassification, RankedArticleResponse,
} from "./src/api/types.js";
import { sortByHot } from "./src/api/articleSort.js";
import { capture, settle } from "./src/core/capture.js";
import { appError, type AppError } from "./src/core/errors.js";
import { isRecord, isStringArray, isStringRecord } from "./src/core/guards.js";
import { err, ok, type Result } from "./src/core/result.js";
import { findUi, renderFeedPreview, type Ui } from "./src/ui/dom.js";
import { createPageMachine, failed, load, loaded, type PageData, reset } from "./src/ui/pageMachine.js";
import { closeModal } from "./src/ui/render.js";

// ---------- API response checks (data from the network is not trusted) ----------

type Guard<T> = (value: unknown) => value is T;

const FORMATS: readonly FeedFormat[] = ["rss", "atom", "rss1"];
const isFeedFormat = (value: unknown): value is FeedFormat => FORMATS.some((format) => format === value);

const isApiErrorResponse = (data: unknown): data is ApiErrorResponse =>
  isRecord(data) && typeof data["error"] === "string" && typeof data["code"] === "string";

const isFeed = (value: unknown): value is FeedListItem =>
  isRecord(value) && typeof value["id"] === "string" && typeof value["name"] === "string"
  && (value["source"] === "default" || value["source"] === "user")
  && (value["format"] === null || isFeedFormat(value["format"]))
  && (value["updated_at"] === null || typeof value["updated_at"] === "string")
  && typeof value["topic"] === "string" && isStringRecord(value["metadata"])
  && typeof value["count"] === "number";

const isFeedList = (value: unknown): value is FeedListItem[] => Array.isArray(value) && value.every(isFeed);

const ARTICLE_FIELDS = ["title", "link", "image", "summary", "body", "date", "author"];

const isArticle = (value: unknown): value is ArticleResponse =>
  isRecord(value)
  && typeof value["id"] === "number"
  && typeof value["hits"] === "number"
  && ARTICLE_FIELDS.every((field) => typeof value[field] === "string")
  && isStringArray(value["tags"]) && isStringArray(value["metaTags"]) && isStringArray(value["keywords"]);

const isArticleList = (value: unknown): value is ArticleResponse[] => Array.isArray(value) && value.every(isArticle);

const isScoreBreakdown = (value: unknown): boolean =>
  isRecord(value)
  && [
    "relevancy", "clinicalBm25", "context", "evidence", "nonMedicalPenalty",
    "novelty", "timeRelevancy", "pageRank", "systemPreference", "userPreference",
  ]
    .every((factor) => typeof value[factor] === "number");

const isMedicalNewsClassification = (value: unknown): value is MedicalNewsClassification =>
  isRecord(value)
  && typeof value["score"] === "number" && value["score"] >= 0 && value["score"] <= 100
  && ["accept", "review", "reject"].some((decision) => decision === value["decision"])
  && [
    "clinical-research", "pharmaceutical-news", "public-health-news", "healthcare-technology",
    "genuine-medical-news", "celebrity-health-news", "entertainment-news", "general-news",
    "ambiguous-medical-news",
  ].some((category) => category === value["category"])
  && isRecord(value["signals"])
  && typeof value["signals"]["medicalIntent"] === "number"
  && typeof value["signals"]["researchEvidence"] === "number"
  && typeof value["signals"]["celebrityPersonalHealth"] === "boolean"
  && typeof value["signals"]["entertainment"] === "boolean";

const isRankedArticleList = (value: unknown): value is RankedArticleResponse[] =>
  Array.isArray(value) && value.every((article) =>
    isArticle(article) && isRecord(article)
    && typeof article["feedName"] === "string" && typeof article["score"] === "number"
    && isScoreBreakdown(article["scoreBreakdown"])
    && isMedicalNewsClassification(article["classification"]));

const isFeedArticlesResponse = (value: unknown): value is FeedArticlesResponse =>
  isRecord(value) && (value["format"] === null || isFeedFormat(value["format"]))
  && (value["updated_at"] === null || typeof value["updated_at"] === "string")
  && isArticleList(value["articles"]);

const isFeedPreviewResponse = (value: unknown): value is FeedPreviewResponse =>
  isRecord(value)
  && typeof value["title"] === "string"
  && typeof value["url"] === "string"
  && isFeedFormat(value["format"])
  && typeof value["itemCount"] === "number"
  && Array.isArray(value["items"])
  && value["items"].every((item) =>
    isRecord(item) && typeof item["title"] === "string"
    && typeof item["link"] === "string" && typeof item["date"] === "string");

const isAddFeedResponse = (value: unknown): value is AddFeedResponse => isRecord(value) && typeof value["id"] === "string";
const isDeleteFeedResponse = (value: unknown): value is DeleteFeedResponse => isRecord(value) && value["ok"] === true;
const isOkResponse = (value: unknown): value is { ok: true } => isRecord(value) && value["ok"] === true;

// ---------- API ----------

const API = "";
const RANK_INTERESTS_KEY = "rankInterests";

/** One API call: network failure, error status and a wrong answer shape all become an AppError. */
async function api<T>(path: string, opts: RequestInit | undefined, guard: Guard<T>): Promise<Result<T, AppError>> {
  const res = await settle("FETCH_FAILED", "Cannot reach the RSS server. Start it with: npm start", fetch(API + path, opts));
  if (!res.ok) return res;
  const body = await settle("BAD_REQUEST", `The server's answer to ${path} is not JSON`, res.value.json());
  const data: unknown = body.ok ? body.value : {};
  if (!res.value.ok) {
    return err(isApiErrorResponse(data)
      ? appError("BAD_REQUEST", data.error, { status: res.value.status })
      : appError("HTTP_ERROR", `Request failed (${res.value.status})`, { status: res.value.status }));
  }
  return guard(data) ? ok(data) : err(appError("BAD_REQUEST", `Invalid response format from ${path}`));
}

// ---------- the app ----------

interface App {
  readonly ui: Ui;
  readonly page: StateMachine<PageData>;
  feeds: FeedListItem[];
  current: string | null;
  selectionVersion: number;
  selectedTag: string | null;
  rankedMode: boolean;
  mixedMode: boolean;
  selectedRegion: string | null;
  pendingPreview: FeedPreviewResponse | null;
  pinnedFeedIds: string[];
}

/** Tells the page machine, and marks the current state on the rail. */
async function go(app: App, send: (page: StateMachine<PageData>) => Promise<unknown>): Promise<void> {
  await send(app.page);
  const state = app.page.snapshot().state.name;
  document.body.dataset["state"] = state;
  document.querySelectorAll<HTMLLIElement>(".rail li").forEach((li) => li.classList.toggle("on", li.dataset["s"] === state));
}
const showLoading = (app: App): Promise<void> => go(app, (page) => page.send(load));
const showFailure = (app: App, error: AppError): Promise<void> => go(app, (page) => page.send(failed, { message: error.message }));
const showArticles = (app: App, data: FeedArticlesResponse): Promise<void> => go(app, (page) => page.send(loaded, data));

function currentSort(app: App): "hot" | "hits" | "date" {
  const value = app.ui.sortBy.value;
  return value === "hits" || value === "date" ? value : "hot";
}

function renderRegionOptions(app: App): void {
  const countries = [...new Set(app.feeds.map((feed) => feed.metadata["country"] ?? "").filter(Boolean))].sort((a, b) => a.localeCompare(b));
  app.ui.regionBy.replaceChildren(new Option("All regions", ""));
  for (const country of countries) app.ui.regionBy.add(new Option(country, country));
}

function setScope(app: App, label: string): void {
  app.ui.scopeLabel.textContent = label;
  app.ui.scopeLabel.title = label;
}

function renderFeedList(app: App): void {
  const { ui } = app;
  ui.feedList.innerHTML = "";
  ui.feedCount.textContent = String(app.feeds.length);
  const byArticles = ui.feedSortBy.value === "articles";
  const region = app.selectedRegion?.toLowerCase() ?? null;
  const visible = app.feeds
    .filter((feed) => !region || feed.metadata["country"]?.toLowerCase() === region)
    .slice()
    .sort((a, b) => {
      const aPin = app.pinnedFeedIds.indexOf(a.id);
      const bPin = app.pinnedFeedIds.indexOf(b.id);
      if (aPin !== -1 || bPin !== -1) {
        if (aPin === -1) return 1;
        if (bPin === -1) return -1;
        return aPin - bPin;
      }
      return byArticles ? b.count - a.count || a.name.localeCompare(b.name) : a.name.localeCompare(b.name);
    });

  for (const f of visible) {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.className = "feed-select";
    b.textContent = f.name;
    b.title = `Topic: ${f.topic}`;
    if (!app.mixedMode && !app.rankedMode && f.id === app.current) b.classList.add("on");
    b.onclick = () => void selectFeed(app, f.id);
    li.appendChild(b);
    const pin = document.createElement("button");
    const isPinned = app.pinnedFeedIds.includes(f.id);
    pin.type = "button";
    pin.className = isPinned ? "pin on" : "pin";
    pin.textContent = isPinned ? "★" : "☆";
    pin.title = isPinned ? `Unpin ${f.name}` : `Pin ${f.name} to the top`;
    pin.setAttribute("aria-label", pin.title);
    pin.setAttribute("aria-pressed", String(isPinned));
    pin.onclick = () => toggleFeedPin(app, f.id);
    li.appendChild(pin);
    if (f.source === "user") { // feeds added by the user can be removed
      const x = document.createElement("button");
      x.type = "button";
      x.textContent = "✕";
      x.title = `Remove ${f.name}`;
      x.setAttribute("aria-label", `Remove ${f.name}`);
      x.className = "rm";
      x.onclick = () => void removeFeed(app, f.id);
      li.appendChild(x);
    }
    ui.feedList.appendChild(li);
  }
  ui.mixedBtn.classList.toggle("on", app.mixedMode);
  ui.mixedBtn.textContent = app.selectedRegion ? app.selectedRegion : "All regions";
  ui.refreshBtn.textContent = app.mixedMode ? "Reload articles" : "Refresh feed";
}

function toggleFeedPin(app: App, id: string): void {
  const index = app.pinnedFeedIds.indexOf(id);
  if (index >= 0) app.pinnedFeedIds.splice(index, 1);
  else app.pinnedFeedIds.push(id);
  void capture("INTERNAL_ERROR", "localStorage pinned feeds", () =>
    localStorage.setItem("pinnedFeeds", app.pinnedFeedIds.join(","))).then((saved) => {
    if (!saved.ok) console.warn("[preferences]", saved.error.message);
  });
  renderFeedList(app);
}

async function loadFeedList(app: App): Promise<Result<FeedListItem[], AppError>> {
  const r = await api("/api/feeds", undefined, isFeedList);
  if (r.ok) app.feeds = r.value;
  return r;
}

/** Hot score: 60% local opens, 40% recency. */
function sortForView<T extends ArticleResponse>(articles: T[], sort: "hot" | "hits" | "date"): T[] {
  const time = (article: ArticleResponse): number => Date.parse(article.date) || 0;
  if (sort === "date") return articles.sort((a, b) => time(b) - time(a));
  if (sort === "hits") return articles.sort((a, b) => b.hits - a.hits || time(b) - time(a));
  return sortByHot(articles);
}

async function selectFeed(app: App, id: string, refresh = false): Promise<void> {
  Object.assign(app, { current: id, selectedTag: null, rankedMode: false, mixedMode: false });
  app.ui.activeTag.textContent = "";
  app.ui.clearTag.hidden = true;
  const selectedFeed = app.feeds.find((feed) => feed.id === id);
  setScope(app, selectedFeed?.name ?? "Selected feed");
  const version = ++app.selectionVersion;
  void capture("INTERNAL_ERROR", "localStorage", () => localStorage.setItem("feed", id)); // remember it across reloads
  renderFeedList(app);
  await showLoading(app);
  // POST .../refresh downloads again; GET .../articles reads what SQLite has.
  const r = refresh
    ? await api(`/api/feeds/${id}/refresh?sort=${currentSort(app)}`, { method: "POST" }, isFeedArticlesResponse)
    : await api(`/api/feeds/${id}/articles?sort=${currentSort(app)}`, undefined, isFeedArticlesResponse);
  if (version !== app.selectionVersion) return; // the user picked another feed meanwhile
  await (r.ok ? showArticles(app, r.value) : showFailure(app, r.error));
  renderFeedList(app);
}

async function loadTag(app: App, tag: string): Promise<void> {
  Object.assign(app, { rankedMode: false, mixedMode: false, selectedTag: tag });
  const version = ++app.selectionVersion;
  app.ui.activeTag.textContent = `Tag: ${tag}`;
  app.ui.clearTag.hidden = false;
  setScope(app, `Topic: ${tag}`);
  await showLoading(app);
  const r = await api(`/api/articles?tag=${encodeURIComponent(tag)}&sort=${currentSort(app)}`, undefined, isArticleList);
  if (version !== app.selectionVersion) return;
  if (!r.ok) return showFailure(app, r.error);
  await showArticles(app, { format: null, updated_at: null, articles: r.value });
  app.ui.status.textContent = `${r.value.length} articles tagged “${tag}”`;
  renderFeedList(app);
}

async function loadMixedArticles(app: App): Promise<void> {
  Object.assign(app, { selectedTag: null, rankedMode: false, mixedMode: true });
  app.ui.activeTag.textContent = "";
  app.ui.clearTag.hidden = true;
  setScope(app, app.selectedRegion ?? "All regions");
  const version = ++app.selectionVersion;
  renderFeedList(app);
  await showLoading(app);
  const params = new URLSearchParams({ sort: currentSort(app) });
  if (app.selectedRegion) params.set("region", app.selectedRegion);
  const r = await api(`/api/articles/mixed?${params.toString()}`, undefined, isArticleList);
  if (version !== app.selectionVersion) return;
  if (!r.ok) return showFailure(app, r.error);
  await showArticles(app, { format: null, updated_at: null, articles: sortForView(r.value, currentSort(app)) });
  app.ui.status.textContent = app.selectedRegion
    ? `${r.value.length} articles from ${app.selectedRegion}`
    : `${r.value.length} articles across all regions`;
}

async function loadRankedArticles(app: App): Promise<void> {
  const interests = app.ui.rankInterests.value.split(/[,;\n]/).map((interest) => interest.trim()).filter(Boolean);
  if (interests.length > 30 || interests.some((interest) => interest.length > 60)) {
    return showFailure(app, appError("BAD_REQUEST", "Use at most 30 interests, each no longer than 60 characters."));
  }
  const uniqueInterests = [...new Map(interests.map((interest) => [interest.toLowerCase(), interest])).values()];
  Object.assign(app, { selectedTag: null, rankedMode: true, mixedMode: false });
  app.ui.activeTag.textContent = "";
  app.ui.clearTag.hidden = true;
  setScope(app, app.selectedRegion ? `Ranked · ${app.selectedRegion}` : "Ranked · All regions");
  const version = ++app.selectionVersion;
  await showLoading(app);
  const r = await api("/api/articles/ranked", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ interests: uniqueInterests, region: app.selectedRegion }),
  }, isRankedArticleList);
  if (version !== app.selectionVersion) return;
  if (!r.ok) return showFailure(app, r.error);
  await showArticles(app, { format: null, updated_at: null, articles: sortForView(r.value.slice(), currentSort(app)) });
  const accepted = r.value.filter((article) => article.classification.decision === "accept").length;
  const review = r.value.filter((article) => article.classification.decision === "review").length;
  app.ui.status.textContent = `${r.value.length} ranked articles · ${accepted} accepted · ${review} for review`;
  renderFeedList(app);
}

async function recordArticleOpen(id: number): Promise<void> {
  const r = await api(`/api/articles/${id}/view`, { method: "POST" }, isOkResponse);
  if (!r.ok) console.warn("[article-view]", r.error.message);
}

// ---------- add / remove feeds ----------

/** Adds the feed on the server, then reloads the list. Returns the new feed's id. */
async function postFeed(app: App, url: string): Promise<Result<string, AppError>> {
  const added = await api("/api/feeds", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  }, isAddFeedResponse);
  if (!added.ok) return added;
  const list = await loadFeedList(app);
  return list.ok ? ok(added.value.id) : list;
}

async function previewFeed(app: App): Promise<void> {
  let url = app.ui.feedUrl.value.trim();
  if (!url) return showFailure(app, appError("BAD_REQUEST", "Enter a feed or publisher website address first."));
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  app.ui.addBtn.disabled = true;
  app.ui.addBtn.textContent = "Checking feed…";
  const r = await api("/api/feeds/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  }, isFeedPreviewResponse);
  app.ui.addBtn.disabled = false;
  app.ui.addBtn.textContent = "Preview feed";
  if (!r.ok) return showFailure(app, r.error);
  app.pendingPreview = r.value;
  renderFeedPreview(app.ui, r.value);
  app.ui.status.textContent = `${r.value.itemCount} direct article links found. Not added yet.`;
  app.ui.feedPreview.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function dismissFeedPreview(app: App, message: string): void {
  app.pendingPreview = null;
  app.ui.feedPreview.hidden = true;
  app.ui.previewItems.replaceChildren();
  app.ui.status.textContent = message;
}

async function addPreviewedFeed(app: App): Promise<void> {
  const preview = app.pendingPreview;
  if (!preview) return showFailure(app, appError("BAD_REQUEST", "Preview a feed before adding it."));
  app.ui.confirmAddFeed.disabled = true;
  app.ui.cancelPreview.disabled = true;
  const r = await postFeed(app, preview.url);
  app.ui.confirmAddFeed.disabled = false;
  app.ui.cancelPreview.disabled = false;
  if (!r.ok) return showFailure(app, r.error);
  app.ui.feedUrl.value = "";
  dismissFeedPreview(app, "Source added to your feed list.");
  await selectFeed(app, r.value);
}

async function removeFeed(app: App, id: string): Promise<void> {
  if (!confirm("Remove this feed and its saved articles?")) return;
  const removed = await api(`/api/feeds/${id}`, { method: "DELETE" }, isDeleteFeedResponse);
  const list = removed.ok ? await loadFeedList(app) : removed;
  if (!list.ok) return showFailure(app, list.error);
  app.current = null;
  ++app.selectionVersion;
  renderFeedList(app);
  const first = app.feeds[0];
  if (first) return selectFeed(app, first.id);
  app.ui.cards.innerHTML = "";
  await go(app, (page) => page.send(reset));
}

// ---------- events ----------

function wireEvents(app: App): void {
  const { ui } = app;
  ui.closeModal.onclick = () => closeModal(ui);
  ui.modal.onclick = (e: MouseEvent): void => {
    if (e.target === ui.modal) closeModal(ui);
  };
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") closeModal(ui);
    if (e.key === "Tab" && !ui.modal.classList.contains("hidden")) {
      const focusable = [...ui.modal.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )].filter((element) => !element.hidden);
      const first = focusable[0];
      const last = focusable.at(-1);
      if (e.shiftKey && document.activeElement === first && last) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last && first) {
        e.preventDefault();
        first.focus();
      }
    }
  });
  document.querySelectorAll<HTMLButtonElement>(".view button").forEach((b) => {
    b.onclick = () => {
      ui.cards.className = b.dataset["view"] ?? "grid";
      document.querySelectorAll<HTMLButtonElement>(".view button").forEach((x) => x.classList.toggle("on", x === b));
    };
  });
  ui.sortBy.addEventListener("change", () => {
    if (app.rankedMode) void loadRankedArticles(app);
    else if (app.selectedTag) void loadTag(app, app.selectedTag);
    else if (app.mixedMode) void loadMixedArticles(app);
    else if (app.current) void selectFeed(app, app.current);
  });
  ui.regionBy.addEventListener("change", () => {
    app.selectedRegion = ui.regionBy.value || null;
    renderFeedList(app);
    void loadMixedArticles(app);
  });
  ui.feedSortBy.addEventListener("change", () => renderFeedList(app));
  ui.mixedBtn.onclick = () => {
    app.selectedRegion = null;
    ui.regionBy.value = "";
    renderFeedList(app);
    void loadMixedArticles(app);
  };
  ui.clearTag.onclick = () => {
    Object.assign(app, { selectedTag: null, rankedMode: false, mixedMode: false });
    ui.activeTag.textContent = "";
    ui.clearTag.hidden = true;
    if (app.current) void selectFeed(app, app.current);
    else {
      setScope(app, "All regions");
      void go(app, (page) => page.send(reset));
    }
  };
  ui.addBtn.onclick = () => void previewFeed(app);
  ui.feedUrl.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Enter") void previewFeed(app);
  });
  ui.confirmAddFeed.onclick = () => void addPreviewedFeed(app);
  ui.cancelPreview.onclick = () => dismissFeedPreview(app, "Preview closed. The source was not added.");
  ui.refreshBtn.onclick = () => {
    if (app.mixedMode) void loadMixedArticles(app);
    else if (app.current) void selectFeed(app, app.current, true);
  };
  ui.rankBtn.onclick = () => void loadRankedArticles(app);
  ui.rankInterests.addEventListener("change", () => {
    void capture("INTERNAL_ERROR", "localStorage ranking interests", () =>
      localStorage.setItem(RANK_INTERESTS_KEY, ui.rankInterests.value)).then((saved) => {
      if (!saved.ok) console.warn("[preferences]", saved.error.message);
    });
  });
}

// ---------- init ----------

async function init(): Promise<void> {
  const ui = findUi();
  if (!ui.ok) return console.error("[page]", ui.error.message);
  // The page machine needs `app` for its hooks, and `app` needs the machine: one late-bound reference.
  const holder: { app?: App } = {};
  const page = createPageMachine({
    ui: ui.value,
    onArticleOpen: (id) => void recordArticleOpen(id),
    onTagSelect: (tag) => { if (holder.app) void loadTag(holder.app, tag); },
    hasFeed: () => (holder.app?.current ?? null) !== null,
  });
  if (!page.ok) return console.error("[page]", page.error.message);
  const app: App = {
    ui: ui.value, page: page.value, feeds: [], current: null, selectionVersion: 0,
    selectedTag: null, rankedMode: false, mixedMode: false, selectedRegion: null,
    pendingPreview: null, pinnedFeedIds: [],
  };
  holder.app = app;
  const interests = await capture("INTERNAL_ERROR", "localStorage ranking interests", () =>
    localStorage.getItem(RANK_INTERESTS_KEY));
  if (interests.ok && interests.value) ui.value.rankInterests.value = interests.value;
  else if (!interests.ok) console.warn("[preferences]", interests.error.message);
  const pinned = await capture("INTERNAL_ERROR", "localStorage pinned feeds", () => localStorage.getItem("pinnedFeeds"));
  if (pinned.ok && pinned.value) app.pinnedFeedIds = pinned.value.split(",").filter(Boolean);
  else if (!pinned.ok) console.warn("[preferences]", pinned.error.message);
  await page.value.start();
  wireEvents(app);
  ui.value.feedUrl.value = "";
  void capture("INTERNAL_ERROR", "localStorage", () => localStorage.removeItem("lastFeedUrl"));
  const list = await loadFeedList(app);
  if (!list.ok) return showFailure(app, list.error);
  app.pinnedFeedIds = app.pinnedFeedIds.filter((id) => app.feeds.some((feed) => feed.id === id));
  renderRegionOptions(app);
  renderFeedList(app);
  await loadMixedArticles(app);
}

void init();
