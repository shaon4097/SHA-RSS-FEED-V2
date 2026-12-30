// Table-driven state machine: a HashMap lookup replaces if/else and switch.

import { ok, fail, type Result } from "./result";
import { WILDCARD_EVENT, type ActionResult, type Transition } from "./types";

const key = (state: string, event: string): string => `${state}|${event}`;

export class TableDrivenStateMachine<S extends string, E extends string, C> {
  /** "STATE|EVENT" -> candidate rows, in table order. */
  private readonly table = new Map<string, Transition<S, E, C>[]>();

  constructor(rows: readonly Transition<S, E, C>[], public state: S) {
    for (const row of rows) {
      const k = key(row.from, row.event);
      this.table.set(k, [...(this.table.get(k) ?? []), row]);
    }
  }

  /** First row for this key whose condition holds. */
  private pick(event: string, ctx: C): Transition<S, E, C> | undefined {
    return this.table.get(key(this.state, event))?.find((row) => !row.condition || row.condition(ctx));
  }

  /** Runs one transition and returns whatever its action returned. */
  send(event: E, ctx: C): Result<ActionResult<E>> {
    const row = this.pick(event, ctx) ?? this.pick(WILDCARD_EVENT, ctx);
    if (!row) return fail(`NO_TRANSITION ${this.state}|${event}`);
    if (row.guard && !row.guard(ctx)) return fail(row.error ?? `GUARD_BLOCKED ${this.state}|${event}`);
    this.state = row.to;
    return ok(row.action?.(ctx));
  }

  /** Sends `first`, then keeps sending the events actions return, until an action returns nothing. */
  async run(first: E, ctx: C, maxSteps = 50): Promise<Result<S>> {
    let event: E | void = first;
    for (let step = 0; event; step++) {
      if (step >= maxSteps) return fail("TOO_MANY_STEPS");
      const r = this.send(event, ctx);
      if (!r.success) return fail(r.error);
      event = await r.data;
    }
    return ok(this.state);
  }
}
