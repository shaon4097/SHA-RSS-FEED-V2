// One Result type for the whole app: the same one Symlab FSM returns.
//
//   ok(value)  -> { ok: true, value }
//   err(error) -> { ok: false, error }
//
// Every function that can fail returns Result<T, AppError>. Nothing throws.
export { done, err, ok, type Result } from "@fhr-den/symlab-fsm";
