// Exhaustiveness at compile time.
//
//   switch (code) { case "A": ...; case "B": ...; default: return assertNever(code); }
//
// If a new code is added to the union and not handled, `code` is no longer `never`
// at the default branch, and `tsc` fails. Nothing runs here at run time.

/** Compile error when a switch over a union misses a case. */
export function assertNever(value: never): never {
  return value;
}
