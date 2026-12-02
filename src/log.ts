/**
 * Tiny leveled logger for the Worker + Durable Object.
 *
 * Edge-native: each call is one `console.*` with a JSON object, so Workers Logs indexes every
 * field — `{ ...fields, level, message: "event.name" }`, the reserved keys written last so a
 * field can't shadow them. ADR 0014.
 *
 * The threshold is module-global and set once per request/DO via `setLogLevel(env.LOG_LEVEL)`.
 * It defaults to `warn` so unconfigured contexts (e.g. tests) stay quiet.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let threshold: LogLevel = "warn";

/** Set the minimum level to emit. Unknown/empty values are ignored (threshold unchanged). */
export function setLogLevel(level: string | undefined): void {
  if (level && level in ORDER) threshold = level as LogLevel;
}

/**
 * Log fields for a caught error: `error` is its one-line text, `stack` (dropped when absent)
 * lets Workers Logs show where it came from. Spread into the fields: `{ ...errorFields(err) }`.
 */
export function errorFields(err: unknown): { error: string; stack?: string } {
  return { error: String(err), stack: err instanceof Error ? err.stack : undefined };
}

function emit(level: LogLevel, event: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < ORDER[threshold]) return;
  const entry: Record<string, unknown> = {};
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) entry[key] = value;
    }
  }
  entry.level = level;
  entry.message = event;
  console[level](entry);
}

export const log = {
  debug: (event: string, fields?: Record<string, unknown>) => emit("debug", event, fields),
  info: (event: string, fields?: Record<string, unknown>) => emit("info", event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emit("warn", event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emit("error", event, fields),
};
