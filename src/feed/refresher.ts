// Refreshing feeds through their machines, for the server: refresh(feedId) answers when that
// feed's refresh has finished (saved or given up). Two requests for the same feed share one
// refresh: the second joins the one already running instead of starting another.

import { type Immutable, realClock, type Scheduler, type StateMachine, type Step } from "@fhr-den/symlab-fsm";
import { appError, type AppError, fromFsmError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { createFeedMachine, refresh, type Run } from "./feedMachine.js";
import type { Chain, FeedDeps, StoredFeed } from "./types.js";

export interface RefresherDeps extends FeedDeps {
  getFeed(feedId: string): Promise<Result<StoredFeed | null, AppError>>;
}

export interface Refresher {
  /** Refreshes one feed; answers the number of items saved, or why not. Never rejects. */
  refresh(feedId: string): Promise<Result<number, AppError>>;
  /** Stops a feed's machine (the feed was removed). Safe to call twice. */
  forget(feedId: string): Promise<void>;
  /** The feed's machine, if it has one (for tests and diagrams). */
  machineOf(feedId: string): StateMachine<Run> | undefined;
}

const CHAINS: readonly Chain[] = ["full", "direct"];
const asChain = (name: string): Chain | undefined => CHAINS.find((chain) => chain === name);

/** One feed's machine, the outcome of each finished cycle, and who waits for which cycle. */
interface Entry {
  readonly machine: StateMachine<Run>;
  readonly finished: Map<number, Result<number, AppError>>;
  readonly waiters: Map<number, Array<(result: Result<number, AppError>) => void>>;
}

export function createRefresher(deps: RefresherDeps, options: { scheduler?: Scheduler; waitMs?: number } = {}): Refresher {
  const scheduler = options.scheduler ?? realClock;
  const waitMs = options.waitMs ?? settings.refresh.waitForRefreshMs;
  const entries = new Map<string, Entry>();

  async function entryOf(feedId: string): Promise<Result<Entry, AppError>> {
    const known = entries.get(feedId);
    if (known) return ok(known);
    const built = createFeedMachine(feedId, deps, scheduler);
    if (!built.ok) return built;
    const entry: Entry = { machine: built.value, finished: new Map(), waiters: new Map() };
    built.value.subscribe((step) => recordFinish(entry, step));
    entries.set(feedId, entry);
    const started = await built.value.start();
    return started.ok ? ok(entry) : err(fromFsmError(started.error));
  }

  async function refreshFeed(feedId: string): Promise<Result<number, AppError>> {
    const feed = await deps.getFeed(feedId);
    if (!feed.ok) return feed;
    if (!feed.value) return err(appError("FEED_NOT_FOUND", "Unknown feed."));
    const chain = asChain(feed.value.chain);
    if (!chain) return err(appError("CONFIG_ERROR", `Unknown processing chain "${feed.value.chain}" in feeds.json.`));
    const entry = await entryOf(feedId);
    if (!entry.ok) return entry;

    const { machine } = entry.value;
    const sent = await machine.send(refresh, { url: feed.value.url, chain, feedName: feed.value.name, source: feed.value.source });
    // Not accepted = a refresh is already running: join it (its cycle is the current one).
    const cycle = machine.snapshot().context.cycle;
    if (!sent.ok && sent.error.code !== "NO_TRANSITION") return err(fromFsmError(sent.error));
    return waitFor(entry.value, cycle);
  }

  function waitFor(entry: Entry, cycle: number): Promise<Result<number, AppError>> {
    const done = entry.finished.get(cycle);
    if (done) return Promise.resolve(done);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: Result<number, AppError>): void => {
        if (settled) return;
        settled = true;
        cancel();
        resolve(result);
      };
      const list = entry.waiters.get(cycle) ?? [];
      list.push(finish);
      entry.waiters.set(cycle, list);
      // Nothing waits for ever: past waitMs the caller hears BUSY; the refresh itself goes on.
      const cancel = scheduler.schedule(waitMs, () =>
        finish(err(appError("BUSY", "The feed is still refreshing; try again shortly."))));
    });
  }

  /** A step that ends in Ready after Downloading finishes a cycle: keep its outcome, tell its waiters. */
  function recordFinish(entry: Entry, step: Step<Run>): void {
    if (step.to.name !== "Ready" || step.from.name === "Ready") return;
    const run: Immutable<Run> = entry.machine.snapshot().context;
    const result: Result<number, AppError> = run.outcome === "saved"
      ? ok(run.count)
      : err(run.error ?? appError("INTERNAL_ERROR", "Feed refresh failed."));
    entry.finished.set(run.cycle, result);
    // Keep only the latest few outcomes: memory stays bounded however long the server runs.
    for (const old of entry.finished.keys()) if (old < run.cycle - 4) entry.finished.delete(old);
    for (const notify of entry.waiters.get(run.cycle) ?? []) notify(result);
    entry.waiters.delete(run.cycle);
  }

  return {
    refresh: refreshFeed,
    async forget(feedId) {
      const entry = entries.get(feedId);
      entries.delete(feedId);
      if (entry) await entry.machine.stop();
    },
    machineOf: (feedId) => entries.get(feedId)?.machine,
  };
}
