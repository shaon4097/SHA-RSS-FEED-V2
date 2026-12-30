// Typed success / failure, the same shape as the app's Result (Symlab FSM's): { ok, value } or { ok, error }.

/** The table machine's own error: a stable code (from a row's `error` column, or the engine) and a sentence. */
export interface TableError {
  readonly code: string;
  readonly message: string;
}

export type Result<T, E = TableError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });
