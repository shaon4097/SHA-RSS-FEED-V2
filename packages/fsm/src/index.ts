// @rss/fsm: a small, synchronous, table-driven state machine. Knows nothing about RSS.
// The app uses it for the XML parser's hot loops; app lifecycles use Symlab FSM.

export { StateMachine } from "./machine.js";
export { ANY, never, type ActionResult, type Transition } from "./types.js";
export { ok, err, type Result, type TableError } from "./result.js";
