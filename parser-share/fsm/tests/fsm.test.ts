import test from "node:test";
import assert from "node:assert/strict";
import { TableDrivenStateMachine } from "../src";
import { never, type Transition } from "../src";

type S = "A" | "B" | "C";
type E = "GO" | "BACK" | "AUTO" | "PING" | "STOP";
interface Ctx { log: string[]; allowed: boolean; preferC: boolean }

const table: Transition<S, E, Ctx>[] = [
  { from: "A", event: "GO", to: "C", condition: (c) => c.preferC },
  { from: "A", event: "GO", to: "B", guard: (c) => c.allowed, action: (c) => { c.log.push("A->B"); }, error: "NOT_ALLOWED" },
  { from: "A", event: "AUTO", to: "B", action: async (): Promise<E> => "BACK" },
  { from: "B", event: "BACK", to: "A" },
  { from: "B", event: "*", to: "B", action: (c) => { c.log.push("any"); } },
  { from: "B", event: "STOP", to: "B", guard: never, error: "STOPPED" },
  { from: "C", event: "PING", to: "C", action: () => "PING" },
];

const ctx = (over: Partial<Ctx> = {}): Ctx => ({ log: [], allowed: true, preferC: false, ...over });

test("condition false skips the row and the next row is used", () => {
  const fsm = new TableDrivenStateMachine(table, "A");
  const c = ctx();
  assert.equal(fsm.send("GO", c).success, true);
  assert.equal(fsm.state, "B");
  assert.deepEqual(c.log, ["A->B"]);
});

test("condition true picks the first row", () => {
  const fsm = new TableDrivenStateMachine(table, "A");
  fsm.send("GO", ctx({ preferC: true }));
  assert.equal(fsm.state, "C");
});

test("guard false blocks with the row's error and keeps the state", () => {
  const fsm = new TableDrivenStateMachine(table, "A");
  assert.deepEqual(fsm.send("GO", ctx({ allowed: false })), { success: false, error: "NOT_ALLOWED" });
  assert.equal(fsm.state, "A");
});

test("wildcard row catches events without their own row", () => {
  const fsm = new TableDrivenStateMachine(table, "B");
  const c = ctx();
  fsm.send("PING", c);
  assert.deepEqual(c.log, ["any"]);
});

test("an error row (guard: never) wins over the wildcard", () => {
  const fsm = new TableDrivenStateMachine(table, "B");
  assert.deepEqual(fsm.send("STOP", ctx()), { success: false, error: "STOPPED" });
});

test("unknown event returns a failure instead of throwing", () => {
  const fsm = new TableDrivenStateMachine(table, "A");
  const r = fsm.send("PING", ctx());
  assert.equal(r.success, false);
});

test("run() follows the events that actions return", async () => {
  const fsm = new TableDrivenStateMachine(table, "A");
  const r = await fsm.run("AUTO", ctx());
  assert.deepEqual(r, { success: true, data: "A" });   // A -AUTO-> B -BACK-> A
});

test("run() stops an endless loop", async () => {
  const fsm = new TableDrivenStateMachine(table, "C");
  assert.deepEqual(await fsm.run("PING", ctx(), 5), { success: false, error: "TOO_MANY_STEPS" });
});
