import { afterEach, describe, expect, it, vi } from "vitest";
import { errorFields, log, setLogLevel } from "../src/log";

function spyConsole() {
  return {
    debug: vi.spyOn(console, "debug").mockImplementation(() => {}),
    info: vi.spyOn(console, "info").mockImplementation(() => {}),
    warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  setLogLevel("warn"); // reset module-global threshold
});

describe("log thresholds", () => {
  it("suppresses below-threshold levels and emits at/above", () => {
    setLogLevel("info");
    const c = spyConsole();
    log.debug("d");
    log.info("i");
    log.warn("w");
    expect(c.debug).not.toHaveBeenCalled();
    expect(c.info).toHaveBeenCalledTimes(1);
    expect(c.warn).toHaveBeenCalledTimes(1);
  });

  it("at error level, only error emits", () => {
    setLogLevel("error");
    const c = spyConsole();
    log.info("i");
    log.warn("w");
    log.error("e");
    expect(c.info).not.toHaveBeenCalled();
    expect(c.warn).not.toHaveBeenCalled();
    expect(c.error).toHaveBeenCalledTimes(1);
  });

  it("ignores unknown levels (threshold unchanged)", () => {
    setLogLevel("info");
    setLogLevel("bogus");
    const c = spyConsole();
    log.info("i");
    expect(c.info).toHaveBeenCalledTimes(1);
  });
});

describe("log entries", () => {
  it("emits one object: fields as-is, undefined dropped, plus level and message", () => {
    setLogLevel("debug");
    const c = spyConsole();
    log.error("zoom.webhook", {
      zoomEvent: "meeting.started",
      n: 3,
      skip: undefined,
      obj: { a: 1 },
    });

    expect(c.error).toHaveBeenCalledTimes(1);
    expect(c.error.mock.calls[0]).toEqual([
      {
        zoomEvent: "meeting.started",
        n: 3,
        obj: { a: 1 },
        level: "error",
        message: "zoom.webhook",
      },
    ]);
  });

  it("emits just level and message when there are no fields", () => {
    setLogLevel("info");
    const c = spyConsole();
    log.info("request");
    expect(c.info.mock.calls[0]?.[0]).toEqual({ level: "info", message: "request" });
  });

  it("never lets a field shadow the reserved level or message", () => {
    setLogLevel("info");
    const c = spyConsole();
    log.warn("real.event", { message: "spoof", level: "debug" });
    expect(c.warn.mock.calls[0]?.[0]).toEqual({ level: "warn", message: "real.event" });
  });
});

describe("errorFields", () => {
  it("carries an Error's text and its stack", () => {
    const err = new Error("boom");
    expect(errorFields(err)).toEqual({ error: "Error: boom", stack: err.stack });
    expect(err.stack).toContain("boom");
  });

  it("stringifies a non-Error with no stack (dropped from the entry)", () => {
    setLogLevel("info");
    const c = spyConsole();
    log.warn("x.failed", errorFields("nope"));
    expect(c.warn.mock.calls[0]?.[0]).toEqual({
      error: "nope",
      level: "warn",
      message: "x.failed",
    });
  });
});
