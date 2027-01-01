// The page's elements, found once at start-up and checked by type: a missing or renamed id
// in index.html is reported once, instead of failing later. In code, `ui.refreshBtn` is a
// typed property: a typo is a compile error.

import { appError, type AppError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";

/** The element with this id, if it is of this kind. */
function pick<T extends HTMLElement>(id: string, kind: abstract new () => T, missing: string[]): T | null {
  const element = document.getElementById(id);
  if (element instanceof kind) return element;
  missing.push(id);
  return null;
}

export interface Ui {
  readonly status: HTMLElement;
  readonly fmt: HTMLElement;
  readonly feedCount: HTMLElement;
  readonly scopeLabel: HTMLElement;
  readonly cards: HTMLElement;
  readonly refreshBtn: HTMLButtonElement;
  readonly activeTag: HTMLElement;
  readonly clearTag: HTMLButtonElement;
  readonly sortBy: HTMLSelectElement;
  readonly feedSortBy: HTMLSelectElement;
  readonly regionBy: HTMLSelectElement;
  readonly feedList: HTMLUListElement;
  readonly mixedBtn: HTMLButtonElement;
  readonly addBtn: HTMLButtonElement;
  readonly feedUrl: HTMLInputElement;
  readonly rankBtn: HTMLButtonElement;
  readonly rankInterests: HTMLInputElement;
  readonly closeModal: HTMLButtonElement;
  readonly modal: HTMLElement;
  readonly mImg: HTMLImageElement;
  readonly mTitle: HTMLElement;
  readonly mMeta: HTMLElement;
  readonly mBody: HTMLElement;
  readonly mKeywords: HTMLUListElement;
  readonly mKeywordsHeading: HTMLElement;
  readonly mLink: HTMLAnchorElement;
}

/** Finds every element the app uses, or says which ids are missing. */
export function findUi(): Result<Ui, AppError> {
  const missing: string[] = [];
  const ui = {
    status: pick("status", HTMLElement, missing),
    fmt: pick("fmt", HTMLElement, missing),
    feedCount: pick("feedCount", HTMLElement, missing),
    scopeLabel: pick("scopeLabel", HTMLElement, missing),
    cards: pick("cards", HTMLElement, missing),
    refreshBtn: pick("refreshBtn", HTMLButtonElement, missing),
    activeTag: pick("activeTag", HTMLElement, missing),
    clearTag: pick("clearTag", HTMLButtonElement, missing),
    sortBy: pick("sortBy", HTMLSelectElement, missing),
    feedSortBy: pick("feedSortBy", HTMLSelectElement, missing),
    regionBy: pick("regionBy", HTMLSelectElement, missing),
    feedList: pick("feedList", HTMLUListElement, missing),
    mixedBtn: pick("mixedBtn", HTMLButtonElement, missing),
    addBtn: pick("addBtn", HTMLButtonElement, missing),
    feedUrl: pick("feedUrl", HTMLInputElement, missing),
    rankBtn: pick("rankBtn", HTMLButtonElement, missing),
    rankInterests: pick("rankInterests", HTMLInputElement, missing),
    closeModal: pick("closeModal", HTMLButtonElement, missing),
    modal: pick("modal", HTMLElement, missing),
    mImg: pick("mImg", HTMLImageElement, missing),
    mTitle: pick("mTitle", HTMLElement, missing),
    mMeta: pick("mMeta", HTMLElement, missing),
    mBody: pick("mBody", HTMLElement, missing),
    mKeywords: pick("mKeywords", HTMLUListElement, missing),
    mKeywordsHeading: pick("mKeywordsHeading", HTMLElement, missing),
    mLink: pick("mLink", HTMLAnchorElement, missing),
  };
  if (missing.length > 0) return err(appError("INTERNAL_ERROR", `index.html is missing: ${missing.join(", ")}`));
  const {
    status, fmt, feedCount, scopeLabel, cards, refreshBtn, activeTag, clearTag, sortBy, feedSortBy, regionBy, feedList, mixedBtn, addBtn,
    feedUrl, rankBtn, rankInterests, closeModal, modal, mImg, mTitle, mMeta, mBody, mKeywords, mKeywordsHeading, mLink,
  } = ui;
  if (status && fmt && feedCount && scopeLabel && cards && refreshBtn && activeTag && clearTag && sortBy && feedSortBy && regionBy && feedList
    && mixedBtn && addBtn && feedUrl && rankBtn && rankInterests && closeModal && modal && mImg && mTitle && mMeta && mBody && mKeywords
    && mKeywordsHeading && mLink) {
    return ok({
      status, fmt, feedCount, scopeLabel, cards, refreshBtn, activeTag, clearTag, sortBy, feedSortBy, regionBy, feedList, mixedBtn, addBtn,
      feedUrl, rankBtn, rankInterests, closeModal, modal, mImg, mTitle, mMeta, mBody, mKeywords, mKeywordsHeading, mLink,
    });
  }
  return err(appError("INTERNAL_ERROR", "index.html is missing an element."));
}

export function fmtDate(s: string | null | undefined): string {
  if (!s) return "";
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}
