// The browser page as a Symlab FSM machine.
//
//   Idle --Load--> Loading --Loaded [has articles]--> Showing
//   any  --Load--> Loading          --Failed--> Error
//   any  --Reset--> Idle
//
// The page's data travels in events (payloads), never in variables shared with the rest
// of app.ts, so each state draws exactly what its event carried.

import { action, event, from, machine, state, type StateMachine } from "@fhr-den/symlab-fsm";
import type { FeedArticlesResponse } from "../api/types.js";
import { type AppError, fromFsmError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { fmtDate, type Ui } from "./dom.js";
import { renderCards } from "./render.js";

export interface PageData {
  shown: number;
  error: string;
}

export const load = event("Load");
export const loaded = event<FeedArticlesResponse>("Loaded");
export const failed = event<{ message: string }>("Failed");
export const reset = event("Reset");

/** What the page needs from app.ts: what a click on a card or a tag does, and whether a feed is selected. */
export interface PageHooks {
  readonly ui: Ui;
  readonly onArticleOpen: (id: number) => void;
  readonly onTagSelect: (tag: string) => void;
  readonly hasFeed: () => boolean;
}

export function createPageMachine(hooks: PageHooks): Result<StateMachine<PageData>, AppError> {
  const { ui } = hooks;
  const showIdle = action<PageData>("show idle", () => {
    ui.status.textContent = "Pick a feed from the list.";
    ui.fmt.hidden = true;
  });
  const showLoading = action<PageData>("show loading", () => {
    ui.status.textContent = "Loading...";
    ui.cards.innerHTML = "";
    ui.fmt.hidden = true;
    ui.refreshBtn.disabled = true;
  });
  const showArticles = action<PageData, FeedArticlesResponse>("show articles", ({ context, payload }) => {
    context.shown = payload.articles.length;
    ui.status.textContent = `${payload.articles.length} articles, last updated ${fmtDate(payload.updated_at)}`;
    ui.fmt.textContent = (payload.format ?? "").toUpperCase();
    ui.fmt.hidden = !payload.format;
    ui.refreshBtn.disabled = false;
    renderCards(ui, payload.articles, hooks.onArticleOpen, hooks.onTagSelect);
  });
  const showError = action<PageData, { message: string }>("show error", ({ context, payload }) => {
    context.error = payload.message;
    ui.status.textContent = payload.message || "Unknown error";
    ui.refreshBtn.disabled = !hooks.hasFeed();
  });

  const idle = state<PageData>("Idle", { entry: showIdle });
  const loading = state<PageData>("Loading", { entry: showLoading });
  const showing = state<PageData>("Showing");
  const error = state<PageData>("Error");

  const built = machine<PageData>("Page", {
    initial: idle,
    context: { shown: 0, error: "" },
    transitions: [
      from(idle, loading, showing, error).on(load).to(loading),
      from(loading).on(loaded).do(showArticles).to(showing),
      from(idle, loading, showing, error).on(failed).do(showError).to(error),
      from(idle, loading, showing, error).on(reset).to(idle),
    ],
  });
  return built.ok ? ok(built.value) : err(fromFsmError(built.error));
}
