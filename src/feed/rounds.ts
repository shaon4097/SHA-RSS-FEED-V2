// One polling round: every feed by priority, one at a time. A feed that fails is logged and
// the round goes on to the next (Action faults don't halt).

import type { AppError } from "../core/errors.js";
import type { Result } from "../core/result.js";

export interface RoundSummary {
  readonly refreshed: number;
  readonly failed: number;
}

export async function refreshRound(
  ids: Result<readonly string[], AppError>,
  refresh: (id: string) => Promise<Result<number, AppError>>,
  log: (message: string) => void = console.warn,
): Promise<RoundSummary> {
  if (!ids.ok) {
    log(`[refresh] ${ids.error.message}`);
    return { refreshed: 0, failed: 0 };
  }
  let refreshed = 0;
  let failed = 0;
  for (const id of ids.value) {
    const result = await refresh(id);
    if (result.ok) refreshed++;
    else {
      failed++;
      log(`[refresh] ${id} ${result.error.code} - ${result.error.message}`);
    }
  }
  return { refreshed, failed };
}
