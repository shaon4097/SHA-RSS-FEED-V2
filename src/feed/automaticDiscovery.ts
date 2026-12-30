import * as crypto from "node:crypto";
import type { AppError } from "../core/errors.js";
import { ok, type Result } from "../core/result.js";
import { saveRefresh } from "../db/articleRepo.js";
import {
  deleteFeed,
  findFeedId,
  insertDiscoveredFeed,
  listFeedDiscoveryTargets,
  markFeedDiscoveredAt,
} from "../db/feedRepo.js";
import type { Db } from "../db/sql.js";
import { normalize, parseFeed } from "../parser.js";
import { settings } from "../config/settings.js";
import { commonFeedLinks, findFeedLinks } from "./discover.js";

export interface DiscoveryDeps {
  fetchHomepage(url: string): Promise<Result<string, AppError>>;
  fetchFeed(url: string): Promise<Result<string, AppError>>;
}

export interface DiscoverySummary {
  readonly checkedSites: number;
  readonly addedFeeds: number;
  readonly failures: readonly string[];
}

function homepageUrl(feedUrl: string): string | null {
  const parsed = URL.parse(feedUrl);
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return null;
  parsed.pathname = "/";
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

function discoveredId(url: string): string {
  return `d-${crypto.createHash("sha256").update(url).digest("hex").slice(0, 20)}`;
}

export async function discoverFeedsFromRegistry(
  db: Db,
  deps: DiscoveryDeps,
  options: { readonly maxSites?: number; readonly maxCandidatesPerSite?: number } = {},
): Promise<Result<DiscoverySummary, AppError>> {
  const targets = await listFeedDiscoveryTargets(db, options.maxSites ?? settings.feeds.discovery.maxSitesPerRound);
  if (!targets.ok) return targets;
  let addedFeeds = 0;
  const failures: string[] = [];

  for (const target of targets.value) {
    const homepage = homepageUrl(target.url);
    if (!homepage) {
      failures.push(`${target.url}: invalid publisher URL`);
      const marked = await markFeedDiscoveredAt(db, target.id);
      if (!marked.ok) return marked;
      continue;
    }

    const page = await deps.fetchHomepage(homepage);
    if (!page.ok) {
      failures.push(`${homepage}: ${page.error.message}`);
    } else {
      const advertised = findFeedLinks(page.value, homepage);
      const candidates = [...new Set([
        ...advertised,
        ...(advertised.length === 0 ? commonFeedLinks(homepage) : []),
      ])].slice(0, options.maxCandidatesPerSite ?? settings.feeds.discovery.maxCandidatesPerSite);

      for (const candidate of candidates) {
        const existing = await findFeedId(db, candidate, candidate);
        if (!existing.ok) return existing;
        if (existing.value) continue;

        const content = await deps.fetchFeed(candidate);
        if (!content.ok) {
          failures.push(`${candidate}: ${content.error.message}`);
          continue;
        }
        const parsed = parseFeed(content.value);
        if (!parsed.ok) {
          failures.push(`${candidate}: not a valid RSS/Atom feed`);
          continue;
        }

        const id = discoveredId(candidate);
        const name = parsed.value.title.trim() || `${target.name} updates`;
        const registered = await insertDiscoveredFeed(db, id, name, candidate, target.id, homepage);
        if (!registered.ok) return registered;
        if (!registered.value) continue;

        const saved = await saveRefresh(db, id, {
          format: parsed.value.format,
          name,
          url: candidate,
          articles: parsed.value.items.map((item) => normalize(item, parsed.value.format, candidate)),
        });
        if (!saved.ok) {
          const removed = await deleteFeed(db, id);
          if (!removed.ok) return removed;
          failures.push(`${candidate}: could not save discovered feed`);
          continue;
        }
        addedFeeds++;
      }
    }

    const marked = await markFeedDiscoveredAt(db, target.id);
    if (!marked.ok) return marked;
  }

  return ok({ checkedSites: targets.value.length, addedFeeds, failures });
}
