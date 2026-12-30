// Shared pieces for the guarantee tests: a feed, fake network and database, a manual clock.

import { manualClock, type ManualClock } from "@fhr-den/symlab-fsm";
import { appError, type AppError } from "../../src/core/errors.js";
import { err, ok, type Result } from "../../src/core/result.js";
import { createRefresher, type Refresher } from "../../src/feed/refresher.js";
import type { FeedDeps, RefreshData, StoredFeed } from "../../src/feed/types.js";
import { fixture } from "../fixtures.js";

export const RSS = fixture("rss.xml");

export const feed = (id = "f1", url = "http://site/feed"): StoredFeed => ({
  id, name: id, url, source: "default", format: null, updated_at: null, priority: 1, topic: "medical", metadata: "{}", chain: "full",
});

export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export interface Fake {
  readonly deps: FeedDeps;
  readonly fetched: string[];
  readonly saved: RefreshData[];
}

/** fetchText answers with `answer(url, n)` (n: how many times that URL was asked). */
export function fake(answer: (url: string, n: number) => Promise<Result<string, AppError>>, saveResult?: () => Result<void, AppError>): Fake {
  const fetched: string[] = [];
  const saved: RefreshData[] = [];
  return {
    fetched,
    saved,
    deps: {
      fetchText: (url) => {
        fetched.push(url);
        return answer(url, fetched.filter((each) => each === url).length);
      },
      save: (_id, data) => {
        const result = saveResult?.() ?? ok(undefined);
        if (result.ok) saved.push(data);
        return Promise.resolve(result);
      },
    },
  };
}

export const always = (body: string) => (): Promise<Result<string, AppError>> => Promise.resolve(ok(body));
export const failing = (code: "FETCH_FAILED" | "HTTP_ERROR", retryable = false) => (): Promise<Result<string, AppError>> =>
  Promise.resolve(err(appError(code, "nope", { retryable })));

export function refresherFor(fakeDeps: Fake, feeds: readonly StoredFeed[] = [feed()], waitMs?: number): { refresher: Refresher; clock: ManualClock } {
  const clock = manualClock();
  const refresher = createRefresher({
    ...fakeDeps.deps,
    getFeed: (id) => Promise.resolve(ok(feeds.find((each) => each.id === id) ?? null)),
  }, waitMs === undefined ? { scheduler: clock } : { scheduler: clock, waitMs });
  return { refresher, clock };
}

/** Runs `work` while moving the manual clock in `stepMs` steps, until it answers. */
export async function withClock<T>(clock: ManualClock, work: Promise<T>, stepMs = 1500): Promise<T> {
  let done = false;
  const watched = work.then((value) => {
    done = true;
    return value;
  });
  for (let turn = 0; turn < 400 && !done; turn++) {
    await flush();
    clock.advance(stepMs);
  }
  return watched;
}
