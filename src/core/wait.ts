import type { Scheduler } from "@fhr-den/symlab-fsm";
import { capture } from "./capture.js";
import type { AppError } from "./errors.js";
import type { Result } from "./result.js";

/** Waits on the injected clock and converts scheduler failures into a typed result. */
export function waitFor(scheduler: Scheduler, delayMs: number): Promise<Result<void, AppError>> {
  return capture("INTERNAL_ERROR", "Scheduled wait failed", () =>
    new Promise<void>((resolve) => {
      scheduler.schedule(delayMs, resolve);
    }),
  );
}
