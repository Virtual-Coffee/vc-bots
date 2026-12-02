import type { Env } from "../env";
import { errorFields, log } from "../log";
import { createSlackClient } from "./client";

/** `key=val` lines for the alert body; `undefined` values are dropped, objects are JSON. */
function renderFields(fields: Record<string, unknown>): string[] {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const rendered =
      value === null || typeof value === "object"
        ? JSON.stringify(value)
        : // eslint-disable-next-line @typescript-eslint/no-base-to-string -- primitives only here
          String(value);
    parts.push(`${key}=${rendered}`);
  }
  return parts;
}

/**
 * Post an alert to the private `#bot-log` channel (`SLACK_BOTLOG_CHANNEL_ID`). For alerts that
 * aren't a caught exception (e.g. a rejected calendar entry); catch sites call `reportFailure`.
 * Called explicitly, not from `log.ts` — see ADR 0006.
 *
 * Three guarantees on the failure path: no-op when unconfigured, self-swallowing, no recursion.
 */
export async function notifyBotLog(
  env: Env,
  event: string,
  fields?: Record<string, unknown>,
): Promise<void> {
  if (!env.SLACK_BOTLOG_CHANNEL_ID) return;

  const detail = fields ? renderFields(fields).join("\n") : "";
  const text = detail
    ? `:rotating_light: *${event}*\n\`\`\`${detail}\`\`\``
    : `:rotating_light: *${event}*`;

  try {
    await createSlackClient(env).chat.postMessage({
      channel: env.SLACK_BOTLOG_CHANNEL_ID,
      text,
      unfurl_links: false,
      unfurl_media: false,
    });
  } catch (error) {
    // Don't re-notify — a failed alert would just loop. Local log only.
    log.warn("botlog.notify_failed", { alertEvent: event, ...errorFields(error) });
  }
}

/**
 * The one call for a catch site with no user surface: `log.error`, then alert `#bot-log` with
 * the same fields plus `error` — see ADR 0006. Inherits `notifyBotLog`'s guarantees.
 */
export async function reportFailure(
  env: Env,
  event: string,
  error: unknown,
  fields?: Record<string, unknown>,
): Promise<void> {
  const { error: message, stack } = errorFields(error);
  log.error(event, { ...fields, error: message, stack });
  await notifyBotLog(env, event, { ...fields, error: message }); // no stack in the channel
}
