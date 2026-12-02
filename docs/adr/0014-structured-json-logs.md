# 0014 — Logs are one JSON object per call, so Workers Logs indexes the fields

**Status:** Accepted (2026-12-02).

## Context

Workers Logs (`observability.enabled`) indexes the keys of a logged object; a logged string
becomes one opaque `message`. Cloudflare's best practice is to log JSON objects. `log` used to
emit `[INFO] event key=val` lines, so no field (`meeting`, `kind`, `channel`, …) was filterable,
and caught errors were flattened with `String(error)`, dropping the stack.

## Decision

- **Shape.** `log.<level>("event.name", fields)` emits exactly one
  `console.<level>({ ...fields, level, message: "event.name" })`. `level` and `message` are
  reserved and written last, so a field can never shadow them; `undefined` fields are dropped.
  `message` is the key the Workers Logs dashboard shows as the row text.
- **Errors.** Catch sites spread `errorFields(err)` (`src/log.ts`): `error` (its one-line text)
  and `stack`. `reportFailure` logs both but sends `#bot-log` only `error` (ADR 0006): stacks
  belong in Workers Logs, not the channel. Slack API error codes stay plain `error: code`.
- **Invocation duplicates are debug.** `request`, `slack.request` and `cron.fired` restate the
  invocation log Workers Logs already writes per request/cron, so they log at `debug`.
- **Source maps.** `wrangler deploy` uploads them by default, so stacks map to `src/` with no
  config key.
- **Credentials.** The CLAUDE.md "Credentials" rule is the guard: fields stay
  `Record<string, unknown>` with no type or lint restriction. An indexed object makes a
  whole-payload dump easier to write, so never log a raw provider payload.

## Consequences

- Dashboard queries filter on any field (`message = "zoom.webhook"`, `meeting = …`).
- A field must not be named `level` or `message`; one that collides with an event-ish name
  takes a qualified key (`zoomEvent`, `alertEvent`).
- Tests assert on the entry objects (`logEntries` / `loggedText`, `test/helpers/log-entries.ts`),
  not on rendered lines.
- `wrangler dev` / `wrangler tail` print objects rather than compact lines.
