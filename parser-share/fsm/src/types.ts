// Generic state machine shapes. Knows nothing about RSS, XML or HTTP.

/** Wildcard event: a "*" row matches any event that has no matching row of its own. */
export const WILDCARD_EVENT = "*";

export type ActionResult<E extends string> = E | void | Promise<E | void>;

/** One row of a transition table: Start, Event, End, Condition, Guard, Action. */
export interface Transition<S extends string, E extends string, C> {
  from: S;
  event: E | typeof WILDCARD_EVENT;
  to: S;
  /** false: skip this row and try the next row with the same from + event. */
  condition?: (ctx: C) => boolean;
  /** false: block the transition and fail with `error`. */
  guard?: (ctx: C) => boolean;
  /** Runs after the state changes; may return the next event for run(). */
  action?: (ctx: C) => ActionResult<E>;
  /** Error code returned when the guard blocks. */
  error?: string;
}

/** Guard for rows that describe an error: the transition is never allowed. */
export const never = (): boolean => false;
