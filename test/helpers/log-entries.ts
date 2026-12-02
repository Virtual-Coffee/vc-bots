/**
 * The structured entries a `console.*` spy received from `log` — the first argument of each
 * call (`{ ...fields, level, message }`, ADR 0014).
 */
export function logEntries(spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] {
  return spy.mock.calls.map((c) => c[0] as Record<string, unknown>);
}

/** Every entry the spy received, serialized — for "this secret never reaches a log" checks. */
export function loggedText(spy: { mock: { calls: unknown[][] } }): string {
  return JSON.stringify(logEntries(spy));
}
