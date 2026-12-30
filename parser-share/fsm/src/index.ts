// @rss/fsm: a reusable, table-driven finite state machine. Knows nothing about RSS.

export { TableDrivenStateMachine } from "./machine";
export { WILDCARD_EVENT, never, type ActionResult, type Transition } from "./types";
export { ok, fail, type Result } from "./result";
