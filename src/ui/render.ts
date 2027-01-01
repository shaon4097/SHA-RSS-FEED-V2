// Draws article cards and the article detail dialog.

import type { Immutable } from "@fhr-den/symlab-fsm";
import type { ArticleResponse, RankedArticleResponse } from "../api/types.js";

/** An article as the page machine hands it over: frozen. */
type Shown = Immutable<ArticleResponse & Partial<Pick<
  RankedArticleResponse,
  "classification" | "score" | "scoreBreakdown" | "feedName"
>>>;
import { fmtDate, type Ui } from "./dom.js";

let returnFocus: HTMLElement | null = null;

export function openModal(ui: Ui, a: Shown): void {
  if (ui.modal.classList.contains("hidden")) {
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  const img = ui.mImg;
  img.src = a.image || "";
  img.style.display = a.image ? "block" : "none";
  ui.mTitle.textContent = a.title;
  ui.mMeta.textContent = [a.feedName, a.author, fmtDate(a.date)].filter(Boolean).join(" • ");
  ui.mBody.textContent = a.body || a.summary;
  const keywordList = ui.mKeywords;
  keywordList.replaceChildren(...a.keywords.map((keyword) => {
    const item = document.createElement("li");
    item.textContent = keyword;
    return item;
  }));
  ui.mKeywordsHeading.hidden = a.keywords.length === 0;
  keywordList.hidden = a.keywords.length === 0;
  ui.mLink.href = a.link;
  ui.modal.classList.remove("hidden");
  ui.closeModal.focus();
}

export const closeModal = (ui: Ui): void => {
  if (ui.modal.classList.contains("hidden")) return;
  ui.modal.classList.add("hidden");
  if (returnFocus?.isConnected) returnFocus.focus();
  returnFocus = null;
};

export function renderCards(
  ui: Ui,
  list: readonly Shown[],
  onArticleOpen: (id: number) => void,
  onTagSelect: (tag: string) => void,
): void {
  const box = ui.cards;
  box.innerHTML = "";

  for (const a of list) {
    const card = document.createElement("article");
    card.className = "card";
    card.tabIndex = 0;
    card.setAttribute("aria-label", `Open article: ${a.title}`);

    if (a.image) {
      const img = document.createElement("img");
      img.src = a.image;
      img.loading = "lazy";
      img.alt = "";
      img.onerror = () => img.remove();
      card.appendChild(img);
    }

    const content = document.createElement("div");
    content.className = "card-content";

    const kicker = document.createElement("div");
    kicker.className = "card-kicker";
    if ("score" in a && typeof a.score === "number") {
      const match = document.createElement("span");
      match.className = "match-badge";
      match.textContent = `${Math.round(Math.min(100, Math.max(0, a.score * 100)))}% match`;
      kicker.appendChild(match);
    } else if (a.feedName) {
      const source = document.createElement("span");
      source.className = "source-badge";
      source.textContent = a.feedName;
      kicker.appendChild(source);
    }
    if (a.classification) {
      const classification = document.createElement("span");
      classification.className = "classification-badge";
      classification.dataset["decision"] = a.classification.decision;
      classification.textContent = a.classification.decision;
      kicker.appendChild(classification);
    }
    content.appendChild(kicker);

    const h = document.createElement("h3"); h.textContent = a.title;
    const p = document.createElement("p"); p.textContent = a.summary;
    content.append(h, p);

    const d = document.createElement("small");
    d.className = "article-meta";
    d.textContent = [fmtDate(a.date), `${a.hits} opens`].filter(Boolean).join(" · ");
    content.appendChild(d);

    if ("score" in a && typeof a.score === "number" && "feedName" in a && typeof a.feedName === "string") {
      const rank = document.createElement("small");
      rank.className = "rank-score";
      rank.textContent = `Rank ${a.score.toFixed(3)} · ${a.feedName}`;
      if ("scoreBreakdown" in a && typeof a.scoreBreakdown === "object" && a.scoreBreakdown !== null) {
        rank.title = Object.entries(a.scoreBreakdown)
          .map(([factor, value]) => `${factor}: ${Number(value).toFixed(2)}`)
          .join(" · ");
      }
        content.appendChild(rank);
    }

    const seenLabels = new Set<string>();
    const labels = [
      ...a.tags.map((label) => ({ label, kind: "rss" })),
      ...a.metaTags.map((label) => ({ label, kind: "meta" })),
    ].filter(({ label }) => {
      const key = label.toLowerCase();
      if (seenLabels.has(key)) return false;
      seenLabels.add(key);
      return true;
    }).slice(0, 4);
    if (labels.length) {
      const tags = document.createElement("div");
      tags.className = "tags";
      for (const { label, kind } of labels) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = kind === "rss" ? "tag" : "tag meta-tag";
        button.textContent = label;
        button.title = kind === "rss" ? "RSS category" : "Webpage meta tag";
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          onTagSelect(label);
        });
        tags.appendChild(button);
      }
      content.appendChild(tags);
    }

    if (a.keywords.length) {
      const keywordSection = document.createElement("section");
      keywordSection.className = "keyword-list";
      const heading = document.createElement("strong");
      heading.textContent = "Keywords";
      const list = document.createElement("ul");
      for (const keyword of a.keywords.slice(0, 3)) {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = keyword;
        button.title = "Filter articles by this keyword";
        button.addEventListener("click", (event) => {
          event.stopPropagation();
          onTagSelect(keyword);
        });
        item.appendChild(button);
        list.appendChild(item);
      }
      keywordSection.append(heading, list);
      content.appendChild(keywordSection);
    }

    card.appendChild(content);

    const open = (): void => {
      openModal(ui, a);
      onArticleOpen(a.id);
    };
    card.addEventListener("click", open);
    card.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.target !== card) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    });
    box.appendChild(card);
  }
}
