// Refreshing every feed every 15 minutes, as a Symlab machine.
//
//   Polling --Finished--> Sleeping --Poll (after 15 min)--> Polling
//
// setInterval would start a new round every 15 minutes even if the last one were still
// running (slow feeds), so rounds could pile up. Here a round can only start from Sleeping,
// and the 15 minutes count from the end of the last round.

import { action, after, event, from, machine, type Scheduler, state, type StateMachine } from "@fhr-den/symlab-fsm";
import { capture } from "../core/capture.js";
import { type AppError, fromFsmError } from "../core/errors.js";
import { err, ok, type Result } from "../core/result.js";
import { settings } from "../config/settings.js";

export interface PollerData {
  rounds: number;
}

const finished = event("Finished");
const poll = after(settings.refresh.intervalMs, "Poll");

/** `round` refreshes every feed once; its promise must never reject. Starts polling at once. */
export async function startPoller(round: () => Promise<void>, scheduler?: Scheduler): Promise<Result<StateMachine<PollerData>, AppError>> {
  // The machine, once built: actions that send it their own events reach it through this.
  const self: { machine?: StateMachine<PollerData> } = {};
  const startRound = action<PollerData>("start round", ({ context }) => {
    context.rounds += 1;
    // A round that fails (even by a bug) still ends: Finished is sent either way.
    void capture("INTERNAL_ERROR", "Refresh round failed", round).then((result) => {
      if (!result.ok) console.error("[poller]", result.error.message);
      return self.machine?.send(finished);
    });
  });
  const polling = state<PollerData>("Polling", { entry: startRound });
  const sleeping = state<PollerData>("Sleeping");
  const built = machine<PollerData>("Poller", {
    initial: polling,
    context: { rounds: 0 },
    ...(scheduler ? { scheduler } : {}),
    transitions: [from(polling).on(finished).to(sleeping), from(sleeping).on(poll).to(polling)],
  });
  if (!built.ok) return err(fromFsmError(built.error));
  self.machine = built.value;
  const started = await built.value.start();
  return started.ok ? ok(built.value) : err(fromFsmError(started.error));
}
