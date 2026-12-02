import { runCron } from "./cron";
import type { Env } from "./env";
import { log, setLogLevel } from "./log";
import { route } from "./router";

// DO classes must be exported from the Worker's main module so the runtime can bind them.
export { AvailabilitySheet } from "./bots/availability/durable-object";
export { CoworkingRoom } from "./bots/coworking/durable-object";
export { CalendarSync } from "./bots/calendar-sync/durable-object";

/**
 * Worker entry point: the fetch() HTTP front door and the scheduled() cron handler.
 */
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    setLogLevel(env.LOG_LEVEL);
    return route(req, env, ctx);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    setLogLevel(env.LOG_LEVEL);
    log.debug("cron.fired", { cron: controller.cron }); // prod: the invocation log records it
    return runCron(controller, env);
  },
} satisfies ExportedHandler<Env>;
