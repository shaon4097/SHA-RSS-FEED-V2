// One Symlab state machine per feed: the refresh lifecycle.
//
//   Ready --Refresh--> Downloading --Saved--> Ready
//                      Downloading --Failed [can retry]--> Waiting --Retry (after 1.5 s)--> Downloading
//                      Downloading --Failed [another URL to try]--> Downloading   (discovery)
//                      Downloading --Failed--> Ready                               (gives up, error kept)
//                      Downloading --Too slow (after 60 s)--> Waiting or Ready
//
// What the machine guarantees, by construction:
//   - one refresh per feed at a time: Downloading and Waiting have no rule for Refresh
//   - a late answer from an earlier attempt is refused: every attempt has a ticket
//   - nothing waits for ever: Too slow ends every attempt, the retry count is bounded
//   - the downloading itself runs outside the machine (loader.ts); its answer comes back as an event

import {
  action,
  after,
  event,
  from,
  guard,
  type Immutable,
  machine,
  type Scheduler,
  state,
  type StateMachine,
} from "@fhr-den/symlab-fsm";
import { capture } from "../core/capture.js";
import { appError, type AppError, fromFsmError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";
import { loadOnce } from "./loader.js";
import type { Chain, FeedDeps, FeedSource } from "./types.js";

const { maxAttempts, retryDelayMs, attemptLimitMs, maxFeedCandidates } = settings.refresh;

/** Everything one feed's machine remembers. Plain data only. */
export interface Run {
  feedId: string;
  feedName: string;
  source: FeedSource;
  chain: Chain;
  /** The URL being downloaded now. */
  url: string;
  /** True once a discovered URL replaced the feed's own. */
  discovering: boolean;
  /** Tries of the current URL, from 0. */
  attempt: number;
  /** Increases with every download; an answer carrying an older ticket is stale. */
  ticket: number;
  /** URLs still to try, and URLs tried, in this refresh. */
  queue: string[];
  tried: string[];
  /** Increases with every Refresh. */
  cycle: number;
  outcome: "none" | "saved" | "failed";
  count: number;
  error: AppError | null;
}

export const refresh = event<{ url: string; chain: Chain; feedName: string; source: FeedSource }>("Refresh");
export const saved = event<{ ticket: number; count: number; url: string }>("Saved");
export const failed = event<{ ticket: number; error: AppError; candidates: string[] }>("Failed");
const retry = after(retryDelayMs, "Retry");
const tooSlow = after(attemptLimitMs, "Too slow");

// ---------- decisions (pure functions; guards and actions share them) ----------

const canRetry = (run: Immutable<Run>, error: Immutable<AppError>): boolean =>
  run.chain === "full" && error.retryable && run.attempt < maxAttempts - 1;

/** The queue after adding new candidates: untried, not queued yet, at most maxFeedCandidates. */
function queueWith(run: Immutable<Run>, candidates: readonly string[]): string[] {
  const queue = [...run.queue];
  for (const candidate of candidates) {
    if (queue.length >= maxFeedCandidates) break;
    if (!run.tried.includes(candidate) && !queue.includes(candidate)) queue.push(candidate);
  }
  return queue;
}

const canMoveOn = (run: Immutable<Run>, candidates: readonly string[]): boolean =>
  run.chain === "full" && run.tried.length <= maxFeedCandidates && queueWith(run, candidates).length > 0;

/** The error to report when this refresh gives up. */
function finalError(run: Immutable<Run>, error: Immutable<AppError>): AppError {
  if (!run.discovering) return error;
  return appError("FEED_NOT_FOUND", `Could not find a readable RSS/Atom feed after trying discovered and common feed URLs: ${error.message}`, { status: 422 });
}

// ---------- the machine ----------

/** Builds the machine for one feed. `deps` does the downloading and saving. */
export function createFeedMachine(
  feedId: string,
  deps: FeedDeps,
  scheduler?: Scheduler,
): Result<StateMachine<Run>, AppError> {
  // The machine, once built: actions that send it their own events reach it through this.
  const self: { machine?: StateMachine<Run> } = {};

  const sameTicket = guard<Run, { ticket: number }>("same ticket", ({ context, payload }) => payload.ticket === context.ticket);
  const retryable = guard<Run, { ticket: number; error: AppError }>("can retry",
    ({ context, payload }) => payload.ticket === context.ticket && canRetry(context, payload.error));
  const anotherUrl = guard<Run, { ticket: number; candidates: string[] }>("another URL to try",
    ({ context, payload }) => payload.ticket === context.ticket && canMoveOn(context, payload.candidates));
  const retryAfterTimeout = guard<Run>("can retry after timeout",
    ({ context }) => context.chain === "full" && context.attempt < maxAttempts - 1);

  const beginCycle = action<Run, { url: string; chain: Chain; feedName: string; source: FeedSource }>("begin refresh",
    ({ context, payload }) => {
      context.cycle += 1;
      context.url = payload.url;
      context.chain = payload.chain;
      context.feedName = payload.feedName;
      context.source = payload.source;
      context.discovering = false;
      context.attempt = 0;
      context.queue = [];
      context.tried = [];
      context.outcome = "none";
      context.count = 0;
      context.error = null;
    });

  // Starts one download and returns at once: the answer comes back later as Saved or Failed.
  const startDownload = action<Run>("start download", ({ context }) => {
    context.ticket += 1;
    if (!context.tried.includes(context.url)) context.tried.push(context.url);
    const ticket = context.ticket;
    const job = { feedId: context.feedId, feedName: context.feedName, source: context.source, url: context.url, discovering: context.discovering };
    // capture(): even a bug that throws inside the download becomes a Failed event, not a crash.
    void capture("INTERNAL_ERROR", "Feed download failed unexpectedly", () => loadOnce(job, deps)).then((loaded) => {
      const target = self.machine;
      if (!target) return;
      const outcome = loaded.ok ? loaded.value : { kind: "failed" as const, error: loaded.error, candidates: [] };
      if (outcome.kind === "saved") void target.send(saved, { ticket, count: outcome.count, url: outcome.url });
      else void target.send(failed, { ticket, error: outcome.error, candidates: [...outcome.candidates] });
    });
  });

  const rememberSaved = action<Run, { count: number }>("remember saved", ({ context, payload }) => {
    context.outcome = "saved";
    context.count = payload.count;
    context.error = null;
  });
  const noteError = action<Run, { error: AppError }>("note error", ({ context, payload }) => {
    context.error = payload.error;
  });
  const moveOn = action<Run, { candidates: string[] }>("try next URL", ({ context, payload }) => {
    const queue = queueWith(context, payload.candidates);
    context.url = queue.shift() ?? context.url;
    context.queue = queue;
    context.discovering = true;
    context.attempt = 0;
  });
  const rememberFailed = action<Run, { error: AppError }>("remember failure", ({ context, payload }) => {
    context.outcome = "failed";
    context.error = finalError(context, payload.error);
  });
  const nextAttempt = action<Run>("next attempt", ({ context }) => {
    context.attempt += 1;
  });
  const timedOut = (): AppError => appError("FETCH_TIMEOUT", `No answer within ${attemptLimitMs / 1000} seconds.`, { retryable: true });
  const noteTimeout = action<Run>("note timeout", ({ context }) => {
    context.error = timedOut();
  });
  const rememberTimeout = action<Run>("remember timeout", ({ context }) => {
    context.outcome = "failed";
    context.error = finalError(context, timedOut());
  });

  const ready = state<Run>("Ready");
  const downloading = state<Run>("Downloading", { entry: startDownload });
  const waiting = state<Run>("Waiting");

  const built = machine<Run>(`Feed ${feedId}`, {
    initial: ready,
    context: {
      feedId, feedName: feedId, source: "default", chain: "full", url: "", discovering: false,
      attempt: 0, ticket: 0, queue: [], tried: [], cycle: 0, outcome: "none", count: 0, error: null,
    },
    ...(scheduler ? { scheduler } : {}),
    transitions: [
      from(ready).on(refresh).do(beginCycle).to(downloading),
      from(downloading).on(saved).when(sameTicket).do(rememberSaved).to(ready),
      from(downloading).on(failed).when(retryable).do(noteError).to(waiting),
      from(downloading).on(failed).when(anotherUrl).do(noteError, moveOn).to(downloading),
      from(downloading).on(failed).when(sameTicket).do(rememberFailed).to(ready),
      from(waiting).on(retry).do(nextAttempt).to(downloading),
      from(downloading).on(tooSlow).when(retryAfterTimeout).do(noteTimeout).to(waiting),
      from(downloading).on(tooSlow).do(rememberTimeout).to(ready),
    ],
  });
  if (!built.ok) return err(fromFsmError(built.error));
  self.machine = built.value;
  return ok(built.value);
}
