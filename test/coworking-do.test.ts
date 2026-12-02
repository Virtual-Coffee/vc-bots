import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoworkingRoom } from "../src/bots/coworking/durable-object";
import { INVITE_LINK_TTL_SECONDS, isJoinToken, joinPath } from "../src/bots/coworking/invite-link";
import { publicBaseUrl } from "../src/env";
import type { ZoomMeetingEvent, ZoomMeetingEventType } from "../src/zoom/types";
import {
  createInviteLinkFake,
  type FakeInviteLinks,
  installInviteLinkFake,
} from "./helpers/invite-link-fake";
import {
  createFakeRoomChannelPort,
  type FakeRoomChannelPort,
  installRoomChannelFake,
} from "./helpers/room-channel-fake";

/**
 * The co-working room's session state machine: the real DO (SQLite, alarm, join tokens) driven
 * through `runInDurableObject`, with its two ports swapped for in-memory fakes on every entry (a
 * DO may be re-instantiated between calls, so the swap is repeated rather than done once): the
 * room channel (`test/helpers/room-channel-fake.ts`) and the invite-link mint
 * (`test/helpers/invite-link-fake.ts`). No fetch, no Slack, no Zoom. Card layouts and the
 * standing-invite pointer transitions are covered in room-message.test.ts; this suite asserts
 * the session rows and which message the DO told RoomMessage to post / edit.
 */

let port: FakeRoomChannelPort;
let inviteFake: FakeInviteLinks;

beforeEach(() => {
  port = createFakeRoomChannelPort();
  inviteFake = createInviteLinkFake();
  // Nothing here may reach the network: a fetch means a fake wasn't installed.
  vi.stubGlobal("fetch", () => {
    throw new Error("coworking-do.test.ts: unexpected fetch — a port fake is missing");
  });
});
afterEach(() => vi.unstubAllGlobals());

// --- helpers ---

interface ParticipantInput {
  user_id?: string;
  participant_uuid?: string;
  /** The signed-in joiner's Zoom account id — stable across meetings. */
  participant_user_id?: string;
  user_name: string;
}

function event(type: ZoomMeetingEventType, uuid: string, participant?: ParticipantInput) {
  return eventAt(type, uuid, 1_700_000_000_000, participant);
}

/** Like `event`, but with an explicit `event_ts` (ms) so tests can produce real durations. */
function eventAt(
  type: ZoomMeetingEventType,
  uuid: string,
  tsMs: number,
  participant?: ParticipantInput,
): ZoomMeetingEvent {
  return {
    event: type,
    event_ts: tsMs,
    payload: { object: { id: "4669259563", uuid, ...(participant ? { participant } : {}) } },
  };
}

function room(name: string) {
  return env.COWORKING_ROOM.getByName(name);
}
type RoomStub = ReturnType<typeof room>;

/**
 * Run a callback against the live CoworkingRoom instance with both fakes installed. The
 * test-env binding type isn't narrowed to `CoworkingRoom`, so we cast the instance for the
 * callback — `runInDurableObject` hands back the real object either way.
 */
function withRoom<T>(
  stub: RoomStub,
  fn: (instance: CoworkingRoom, state: DurableObjectState) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub, (instance, state) => {
    const live = instance as unknown as CoworkingRoom;
    installRoomChannelFake(live, port);
    installInviteLinkFake(live, inviteFake);
    return fn(live, state);
  });
}

const send = (stub: RoomStub, ev: ZoomMeetingEvent) =>
  withRoom(stub, (live) => live.handleZoomEvent(ev));
const join = (stub: RoomStub, input: { slackUserId: string; displayName: string | null }) =>
  withRoom(stub, (live) => live.handleJoinRequest(input));
/** Click Join and follow the `/join/<token>` redirect, as the member's browser does. */
async function joinAndOpen(stub: RoomStub, input: { slackUserId: string; displayName: string }) {
  const { joinUrl } = await join(stub, input);
  const token = joinUrl.split("/").at(-1)!;
  await withRoom(stub, (live) => live.resolveJoinToken(token));
}

/** ts of the n-th message the bot posted — every session start / announcement is its own. */
const postedTs = (n: number) => port.posts[n]!.ts;
/** The `ts` of the most recent update — which card was edited last. */
const lastUpdatedTs = () => port.updates.at(-1)!.ts;

async function sessions(stub: RoomStub) {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec("SELECT * FROM session").toArray(),
  );
}
async function participants(stub: RoomStub) {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec("SELECT * FROM participant").toArray(),
  );
}
async function pendingJoins(stub: RoomStub) {
  return runInDurableObject(stub, (_i, state) => state.storage.get("pending_joins"));
}

// --- tests ---

describe("CoworkingRoom — room message lifecycle", () => {
  it("meeting.started posts an open card", async () => {
    const stub = room("m1");
    await send(stub, event("meeting.started", "uuid-1"));

    expect(port.posts).toHaveLength(1);
    expect(port.lastPostJson()).toContain("coworking_join"); // the Join button

    const rows = await sessions(stub);
    expect(rows[0]?.status).toBe("active");
  });

  it("is idempotent for duplicate meeting.started", async () => {
    const stub = room("m2");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(stub, event("meeting.started", "uuid-1"));
    expect(port.posts).toHaveLength(1);
  });

  it("posts a NEW message for every session start so the channel gets notified", async () => {
    const stub = room("life1");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(stub, event("meeting.ended", "uuid-1"));
    await send(stub, event("meeting.started", "uuid-2"));

    // One post per start — the previous session's card is never edited back into an open card,
    // because an edit is silent and wouldn't notify the channel.
    expect(port.posts).toHaveLength(2);
    const open = port.lastPostJson();
    expect(open).toContain("coworking_join");
    // The open card carries the session start time, from the meeting.started event ts.
    expect(open).toContain("Session started at <!date^1700000000^{time}|");

    // The new session edits its own message, not the previous one.
    await send(
      stub,
      event("meeting.participant_joined", "uuid-2", { user_id: "p1", user_name: "Ada" }),
    );
    expect(lastUpdatedTs()).toBe(postedTs(1));
    expect(port.lastUpdateJson()).toContain("Ada");
  });

  it("hands the standing invite to the ended card, then retires it on the next start", async () => {
    const stub = room("cta1");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(stub, event("meeting.ended", "uuid-1"));

    // The ended card IS the standing invite — no separate invite message is posted.
    expect(port.posts).toHaveLength(1);
    const closed = port.lastUpdateJson();
    expect(closed).toContain("session has ended");
    expect(closed).toContain("coworking_join");

    await send(stub, event("meeting.started", "uuid-2"));

    // The old card keeps its stats but loses its button, so only one standing invite exists.
    expect(lastUpdatedTs()).toBe(postedTs(0));
    const retired = port.lastUpdateJson();
    expect(retired).toContain("session has ended");
    expect(retired).not.toContain("coworking_join");
  });

  it("a start with a new uuid force-closes a stale session instead of wedging the room", async () => {
    const stub = room("dbl1");
    await send(stub, event("meeting.started", "uuid-1")); // post #1
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "Ada" }),
    );

    // uuid-1's meeting.ended was never received; a new instance starts. One meeting ID can only
    // have one live instance, so uuid-1 is necessarily stale — close it and open uuid-2 now
    // rather than dropping the start and waiting for the 18h stale-session alarm.
    await send(stub, event("meeting.started", "uuid-2"));

    const rows = await sessions(stub);
    expect(rows.find((r) => r.instance_uuid === "uuid-1")?.status).toBe("ended");
    expect(rows.find((r) => r.instance_uuid === "uuid-2")?.status).toBe("active");

    // The stale session got its ended card, and uuid-2 opened as its own new message (post #2).
    const endedCard = port.updates.some((u) =>
      JSON.stringify(u.blocks).includes("session has ended"),
    );
    expect(endedCard).toBe(true);
    expect(port.posts).toHaveLength(2);
    // uuid-1's card is the last thing edited — retired, so its invite is gone.
    expect(port.lastUpdateJson()).not.toContain("coworking_join");

    // The wedge is gone: a join on the new instance lands and shows up in presence.
    await send(
      stub,
      event("meeting.participant_joined", "uuid-2", { user_id: "p2", user_name: "Bob" }),
    );
    expect(port.lastUpdateJson()).toContain("Bob");
  });

  it("recovers after a missed meeting.ended: the alarm closes and leaves a usable invite", async () => {
    const stub = room("miss1");
    await send(stub, event("meeting.started", "uuid-1")); // post #1
    // meeting.ended never arrives → the stale-session alarm force-closes it. The ended card
    // carries the invite, so no extra message is needed to keep the room reachable.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(port.posts).toHaveLength(1);
    expect(port.lastUpdateJson()).toContain("coworking_join");

    // The next session opens as its own message and retires the alarm-closed card.
    await send(stub, event("meeting.started", "uuid-2"));
    expect(port.posts).toHaveLength(2);
    expect(lastUpdatedTs()).toBe(postedTs(0));
  });

  it("posts the ended card with session length, peak attendance, and a deduped roster", async () => {
    const stub = room("stats1");
    await join(stub, { slackUserId: "U777", displayName: "Ada" }); // member link

    const t0 = 1_700_000_000_000;
    await send(stub, eventAt("meeting.started", "uuid-1", t0));
    // Ada (member) and Bob (guest) overlap → peak 2.
    await send(
      stub,
      eventAt("meeting.participant_joined", "uuid-1", t0 + 60_000, {
        user_id: "p1",
        user_name: "Ada",
      }),
    );
    await send(
      stub,
      eventAt("meeting.participant_joined", "uuid-1", t0 + 120_000, {
        user_id: "p2",
        user_name: "Bob",
      }),
    );
    await send(
      stub,
      eventAt("meeting.participant_left", "uuid-1", t0 + 180_000, {
        user_id: "p1",
        user_name: "Ada",
      }),
    );
    // Ends 90 minutes after it started.
    await send(stub, eventAt("meeting.ended", "uuid-1", t0 + 90 * 60_000));

    // The ended card is the close update — the last edit of the session's own message.
    const ended = port.lastUpdateJson();
    expect(ended).toContain("session has ended");
    expect(ended).toContain("1h 30m"); // total session length
    expect(ended).toContain("*Peak:* 2"); // peak concurrent attendance (section field)
    // Session bookends, threaded from session.started_at + the ended event's ts.
    expect(ended).toContain(`*Started:* <!date^${t0 / 1000}^{time}|`);
    expect(ended).toContain(`*Ended:* <!date^${(t0 + 90 * 60_000) / 1000}^{time}|`);
    // Deduped roster: Ada as a member mention, Bob as a guest name — both retained though Ada left.
    expect(ended).toContain("<@U777>");
    expect(ended).toContain("Bob");
    expect(ended).toContain("(2)");
  });

  it("meeting.ended closes the message in place and clears participants", async () => {
    const stub = room("m3");
    await send(stub, event("meeting.started", "uuid-1")); // open card
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "Ada" }),
    );
    await send(stub, event("meeting.ended", "uuid-1"));

    // The last update is the "session has ended" close, and it carries the standing invite.
    expect(port.lastUpdateJson()).toContain("session has ended");
    expect(port.lastUpdateJson()).toContain("coworking_join");
    // A whole session is exactly one posted message.
    expect(port.posts).toHaveLength(1);

    const rows = await sessions(stub);
    expect(rows[0]?.status).toBe("ended");
    expect(await participants(stub)).toHaveLength(0);
  });
});

describe("CoworkingRoom — participant correlation & presence", () => {
  it("shows an unmatched participant as a guest", async () => {
    const stub = room("c1");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "Guest" }),
    );

    // The presence list shows the guest by display name (no mention).
    const presence = port.lastUpdateJson();
    expect(presence).toContain("Guest");
    expect(presence).not.toContain('"user_id"'); // no mention element — guests are plain text

    const parts = await participants(stub);
    expect(parts[0]?.slack_user_id).toBeNull();
    expect(parts[0]?.external_id).toBe("p1");
  });

  it("maps a member to their slack_id by name and @-mentions them", async () => {
    const stub = room("c2");
    // Member clicks Join first → slack_user_id ↔ display_name recorded.
    await join(stub, { slackUserId: "U777", displayName: "Ada" });

    await send(stub, event("meeting.started", "uuid-1"));
    // No registrant_id on an invite-link join — correlation matches the baked-in name.
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "Ada" }),
    );

    expect(port.lastUpdateJson()).toContain('"user_id":"U777"'); // rich-text mention
    const parts = await participants(stub);
    expect(parts[0]?.slack_user_id).toBe("U777");
    expect(parts[0]?.external_id).toBeNull();
  });

  it("falls back to a plain-named guest when the Zoom name doesn't match any member", async () => {
    const stub = room("c2b");
    await join(stub, { slackUserId: "U777", displayName: "Ada Lovelace" });

    await send(stub, event("meeting.started", "uuid-1"));
    // Signed-in member overrode the pre-filled name → no match → shown as a guest by that name.
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "ada (iPhone)" }),
    );

    const presence = port.lastUpdateJson();
    expect(presence).toContain("ada (iPhone)");
    expect(presence).not.toContain("U777");
    expect((await participants(stub))[0]?.slack_user_id).toBeNull();
  });

  it("links a renamed member to the one join link opened just before their Zoom join", async () => {
    const stub = room("c2r1");
    // 2026-12-01: signed-in Zoom apps showed the account name, not the pre-filled Slack name.
    await joinAndOpen(stub, { slackUserId: "U777", displayName: "Coder Ada" });

    await send(stub, event("meeting.started", "uuid-1"));
    await send(
      stub,
      eventAt("meeting.participant_joined", "uuid-1", Date.now(), {
        user_id: "p1",
        participant_user_id: "zoom-acct-1",
        user_name: "Ada Lovelace",
      }),
    );

    expect(port.lastUpdateJson()).toContain('"user_id":"U777"');
    expect((await participants(stub))[0]?.slack_user_id).toBe("U777");
  });

  it("never ties a Zoom account to a member: a guess holds for its own join only", async () => {
    const stub = room("c2r2");
    const renamed = { participant_user_id: "zoom-acct-1", user_name: "Ada Lovelace" };
    /** Run one session and return who its joiner was matched to (read before it ends). */
    const session = async (uuid: string, opts: { click: boolean }) => {
      if (opts.click) await joinAndOpen(stub, { slackUserId: "U777", displayName: "Coder Ada" });
      await send(stub, event("meeting.started", uuid));
      // A clicked join lands in the opened-link window; an unclicked one (old ts) can't.
      const join = { user_id: `p-${uuid}`, ...renamed };
      await send(
        stub,
        opts.click
          ? eventAt("meeting.participant_joined", uuid, Date.now(), join)
          : event("meeting.participant_joined", uuid, join),
      );
      const matched = (await participants(stub)).find((p) => p.instance_uuid === uuid);
      await send(stub, event("meeting.ended", uuid));
      return matched?.slack_user_id;
    };

    // Guesses can be spoofed (display names) or coincidental (timing), so however many agree,
    // the same signed-in account joining without a click is a guest.
    expect(await session("uuid-1", { click: true })).toBe("U777");
    expect(await session("uuid-2", { click: true })).toBe("U777");
    expect(await session("uuid-3", { click: false })).toBeNull();
  });

  it("keeps an opened-link match when Zoom delivers the same join twice", async () => {
    const stub = room("c2r5");
    await joinAndOpen(stub, { slackUserId: "U777", displayName: "Coder Ada" });
    await send(stub, event("meeting.started", "uuid-1"));
    const dup = eventAt("meeting.participant_joined", "uuid-1", Date.now(), {
      user_id: "p1",
      user_name: "Ada Lovelace", // not signed in: no participant_user_id
    });
    await send(stub, dup);
    await send(stub, dup);

    expect((await participants(stub))[0]?.slack_user_id).toBe("U777");
    expect(port.lastUpdateJson()).toContain('"user_id":"U777"');
  });

  it("stays a guest when more than one member opened a join link in the window", async () => {
    const stub = room("c2r3");
    await joinAndOpen(stub, { slackUserId: "U1", displayName: "Ann" });
    await joinAndOpen(stub, { slackUserId: "U2", displayName: "Bea" });

    await send(stub, event("meeting.started", "uuid-1"));
    await send(
      stub,
      eventAt("meeting.participant_joined", "uuid-1", Date.now(), {
        user_id: "p1",
        user_name: "Someone Else",
      }),
    );

    expect((await participants(stub))[0]?.slack_user_id).toBeNull();
  });

  it("does not credit a link to a stranger once its member is already in the room", async () => {
    const stub = room("c2r4");
    await joinAndOpen(stub, { slackUserId: "U1", displayName: "Ann" });
    await send(stub, event("meeting.started", "uuid-1"));
    const now = Date.now();
    await send(
      stub,
      eventAt("meeting.participant_joined", "uuid-1", now, { user_id: "p1", user_name: "Ann" }),
    );
    await send(
      stub,
      eventAt("meeting.participant_joined", "uuid-1", now, { user_id: "p2", user_name: "Visitor" }),
    );

    const parts = await participants(stub);
    expect(parts.find((p) => p.zoom_user_id === "p2")?.slack_user_id).toBeNull();
  });

  it("a join request with no display name stores no member_link; a Zoom joiner named like the fallback is a guest", async () => {
    const stub = room("c2c");
    // Profile lookup failed upstream → the DO pre-fills a generic name but records nothing.
    await join(stub, { slackUserId: "U777", displayName: null });
    const links = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT COUNT(*) AS n FROM member_link").toArray(),
    );
    expect(links[0]?.n).toBe(0);

    await send(stub, event("meeting.started", "uuid-1"));
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", {
        user_id: "p1",
        user_name: "VirtualCoffee member",
      }),
    );

    // Nobody owns the fallback name, so whoever joins under it is a plain guest.
    const presence = port.lastUpdateJson();
    expect(presence).toContain("VirtualCoffee member");
    expect(presence).not.toContain("U777");
    expect(presence).not.toContain('"user_id"');
    expect((await participants(stub))[0]?.slack_user_id).toBeNull();
  });

  it("a member_link older than the invite TTL no longer correlates; a fresh one does", async () => {
    const stub = room("c2d");
    await join(stub, { slackUserId: "U777", displayName: "Ada" });
    // Age the link past the invite TTL (2h) — the invite it was minted with is dead by now.
    await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec(
        "UPDATE member_link SET created_at = ?",
        Date.now() - INVITE_LINK_TTL_SECONDS * 1000 - 1000,
      ),
    );

    await send(stub, event("meeting.started", "uuid-1"));
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "Ada" }),
    );
    expect(port.lastUpdateJson()).not.toContain("U777");
    expect((await participants(stub))[0]?.slack_user_id).toBeNull();

    // A fresh Join click renews the link, and the next joiner by that name is the member again.
    await join(stub, { slackUserId: "U777", displayName: "Ada" });
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p2", user_name: "Ada" }),
    );
    expect(port.lastUpdateJson()).toContain('"user_id":"U777"');
    const parts = await participants(stub);
    expect(parts.find((p) => p.zoom_user_id === "p2")?.slack_user_id).toBe("U777");
  });

  it("is idempotent for duplicate participant_joined", async () => {
    const stub = room("c3");
    await send(stub, event("meeting.started", "uuid-1"));
    const joined = event("meeting.participant_joined", "uuid-1", {
      user_id: "p1",
      user_name: "Ada",
    });
    await send(stub, joined);
    await send(stub, joined);

    expect(await participants(stub)).toHaveLength(1);
    // The presence list shows Ada exactly once.
    const presence = port.lastUpdateJson();
    expect(presence.split("Ada").length - 1).toBe(1);
  });

  it("participant_left drops the person from the presence list", async () => {
    const stub = room("c4");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "Ada" }),
    );
    await send(
      stub,
      event("meeting.participant_left", "uuid-1", { user_id: "p1", user_name: "Ada" }),
    );

    // The row is soft-deleted (retained for the roster) but marked as left.
    const parts = await participants(stub);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.left_at).not.toBeNull();
    // The latest presence update no longer lists Ada (empty-room nudge instead).
    const presence = port.lastUpdateJson();
    expect(presence).not.toContain("Ada");
    expect(presence.toLowerCase()).toContain("nobody");
  });

  it("a joiner with only participant_uuid is tracked, and their leave matches", async () => {
    const stub = room("c4b");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { participant_uuid: "pu-1", user_name: "Ada" }),
    );
    expect(port.lastUpdateJson()).toContain("Ada");

    await send(
      stub,
      event("meeting.participant_left", "uuid-1", { participant_uuid: "pu-1", user_name: "Ada" }),
    );
    const parts = await participants(stub);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.left_at).not.toBeNull();
    expect(port.lastUpdateJson()).not.toContain("Ada");
  });
});

describe("CoworkingRoom — joins that beat meeting.started (#25)", () => {
  const ada = { user_id: "p1", user_name: "Ada" };

  it("buffers the join and replays it onto the open card when the session starts", async () => {
    const stub = room("e1");
    await send(stub, event("meeting.participant_joined", "uuid-1", ada));
    await send(
      stub,
      event("meeting.participant_joined", "uuid-2", { user_id: "p2", user_name: "Bo" }),
    );
    expect(await participants(stub)).toHaveLength(0);
    expect(port.updates).toHaveLength(0);

    await send(stub, event("meeting.started", "uuid-1"));

    const parts = await participants(stub);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.display_name).toBe("Ada");
    expect((await sessions(stub))[0]?.peak_participants).toBe(1);
    expect(port.updates).toHaveLength(1); // one presence render for the whole replay
    expect(port.lastUpdateJson()).toContain("Ada");
    // Only the started instance's join was taken; the other keeps waiting.
    expect(await pendingJoins(stub)).toEqual([expect.objectContaining({ uuid: "uuid-2" })]);
  });

  it("a leave before the start cancels the buffered join", async () => {
    const stub = room("e2");
    await send(stub, event("meeting.participant_joined", "uuid-1", ada));
    await send(stub, event("meeting.participant_left", "uuid-1", ada));
    expect(await pendingJoins(stub)).toBeUndefined();

    await send(stub, event("meeting.started", "uuid-1"));
    expect(await participants(stub)).toHaveLength(0);
    expect(port.updates).toHaveLength(0);
  });

  it("drops a buffered join whose start comes after the TTL, with a warn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const stub = room("e3");
    await send(stub, event("meeting.participant_joined", "uuid-1", ada));

    now.mockReturnValue(1_700_000_000_000 + 31_000);
    await send(stub, event("meeting.started", "uuid-1"));
    now.mockRestore();

    expect(await participants(stub)).toHaveLength(0);
    expect(await pendingJoins(stub)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ message: "coworking.joined.buffer_expired" }),
    );
    warn.mockRestore();
  });

  it("still drops a join for an instance that already ended, without buffering it", async () => {
    const stub = room("e4");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(stub, event("meeting.ended", "uuid-1"));
    const updates = port.updates.length;

    await send(stub, event("meeting.participant_joined", "uuid-1", ada));
    expect(await participants(stub)).toHaveLength(0);
    expect(await pendingJoins(stub)).toBeUndefined();
    expect(port.updates).toHaveLength(updates);
  });

  it("keeps a buffered join that fails to replay, instead of clearing it first", async () => {
    const stub = room("e6");
    // A non-string user_name makes the replay's identity parse throw mid-record.
    const broken = { user_id: "p1", user_name: 42 } as unknown as ParticipantInput;
    await send(stub, event("meeting.participant_joined", "uuid-1", broken));

    await expect(send(stub, event("meeting.started", "uuid-1"))).rejects.toThrow();
    expect(await pendingJoins(stub)).toEqual([expect.objectContaining({ uuid: "uuid-1" })]);
  });

  it("a duplicate meeting.started doesn't replay the join twice", async () => {
    const stub = room("e5");
    await send(stub, event("meeting.participant_joined", "uuid-1", ada));
    await send(stub, event("meeting.started", "uuid-1"));
    await send(stub, event("meeting.started", "uuid-1"));

    expect(await participants(stub)).toHaveLength(1);
    expect(port.updates).toHaveLength(1);
  });
});

describe("CoworkingRoom — join RPCs", () => {
  it("handleJoinRequest answers with a join url that resolveJoinToken spends", async () => {
    const stub = room("j1");
    inviteFake.joinUrl = "https://zoom.us/w/personal-X";
    const { joinUrl } = await join(stub, { slackUserId: "U1", displayName: "Xavier" });

    // The raw Zoom url never leaves the DO — callers get the bot-hosted /join/<token> url.
    const token = joinUrl.split("/").at(-1)!;
    expect(isJoinToken(token)).toBe(true);
    expect(joinUrl).toBe(`${publicBaseUrl(env)}${joinPath(token)}`);
    expect(await withRoom(stub, (live) => live.resolveJoinToken(token))).toEqual({
      joinUrl: "https://zoom.us/w/personal-X",
    });
  });
});

describe("CoworkingRoom — announcements", () => {
  it("open posts an open card; close turns it into an ended card that carries the invite", async () => {
    const stub = room("ann1");
    await withRoom(stub, (live) => live.adminAnnounceOpen());
    expect(port.posts).toHaveLength(1);
    const open = port.lastPostJson();
    expect(open).toContain("coworking_join"); // the Join button works with no session behind it
    expect(open).not.toContain("Session started at"); // no session, no start line

    const { closed } = await withRoom(stub, (live) => live.adminAnnounceClose());
    expect(closed).toBe(true);
    expect(port.updates).toHaveLength(1);
    expect(lastUpdatedTs()).toBe(postedTs(0));
    const ended = port.lastUpdateJson();
    expect(ended).toContain("That's a wrap");
    expect(ended).toContain("*Peak:* 0");
    expect(ended).not.toContain("Dropped in"); // no roster
    expect(ended).toContain("coworking_join"); // the standing invite

    // The announcement's ended card is retired by the next session like any other.
    await send(stub, event("meeting.started", "uuid-1"));
    expect(lastUpdatedTs()).toBe(postedTs(0));
    expect(port.lastUpdateJson()).not.toContain("coworking_join");
  });

  it("close is a no-op when nothing was announced", async () => {
    const stub = room("ann2");
    expect(await withRoom(stub, (live) => live.adminAnnounceClose())).toEqual({ closed: false });
    expect(port.updates).toHaveLength(0);
  });

  it("a session start closes a lingering open announcement without the invite", async () => {
    const stub = room("ann3");
    await withRoom(stub, (live) => live.adminAnnounceOpen()); // post #1
    await send(stub, event("meeting.started", "uuid-1")); // post #2

    expect(port.posts).toHaveLength(2);
    expect(lastUpdatedTs()).toBe(postedTs(0));
    const ended = port.lastUpdateJson();
    expect(ended).toContain("That's a wrap");
    expect(ended).not.toContain("coworking_join");
    // The announcement is spent — nothing left for an admin close to edit.
    expect(await withRoom(stub, (live) => live.adminAnnounceClose())).toEqual({ closed: false });
  });
});

describe("CoworkingRoom — vanished room message self-healing", () => {
  it("survives the room message being deleted mid-session", async () => {
    const stub = room("heal3");
    await send(stub, event("meeting.started", "uuid-1")); // posts the open card

    port.vanish(postedTs(0)); // deleted by hand
    // The presence update reports vanished — the join webhook must not throw over it.
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "Ada" }),
    );
    // The close update reports vanished too — the session must still end.
    await send(stub, event("meeting.ended", "uuid-1"));

    expect((await sessions(stub))[0]?.status).toBe("ended");
  });

  it("a start still opens the room when the previous ended card was deleted", async () => {
    const stub = room("heal5");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(stub, event("meeting.ended", "uuid-1")); // ended card holds the invite

    port.vanish(postedTs(0));
    // Retiring the vanished card reports vanished — the new session must still open normally,
    // on its own card.
    await send(stub, event("meeting.started", "uuid-2"));
    await send(
      stub,
      event("meeting.participant_joined", "uuid-2", { user_id: "p1", user_name: "Ada" }),
    );
    expect(port.posts).toHaveLength(2);
    expect(lastUpdatedTs()).toBe(postedTs(1));
  });

  it("a retire failure doesn't drop the joins that follow", async () => {
    const stub = room("heal6");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(stub, event("meeting.ended", "uuid-1")); // ended card holds the invite

    // Retiring the ended card fails outright (not a vanished message) — Slack is having a moment.
    port.updateError = new Error("Slack chat.update failed: ratelimited");
    await send(stub, event("meeting.started", "uuid-2"));
    expect((await sessions(stub)).find((r) => r.instance_uuid === "uuid-2")?.status).toBe("active");
    // The old card still holds its invite pointer, so the next takeover retries it.
    expect(
      await runInDurableObject(stub, (_i, state) => state.storage.get("last_closed_message")),
    ).toMatchObject({ ts: postedTs(0) });

    // The session is live, so the join that follows lands and renders.
    port.updateError = null;
    await send(
      stub,
      event("meeting.participant_joined", "uuid-2", { user_id: "p1", user_name: "Ada" }),
    );
    expect(lastUpdatedTs()).toBe(postedTs(1));
    expect(port.lastUpdateJson()).toContain("Ada");
  });

  it("admin close treats a deleted announcement as nothing-to-close", async () => {
    const stub = room("heal4");
    await withRoom(stub, (live) => live.adminAnnounceOpen());

    port.vanish(postedTs(0));
    expect(await withRoom(stub, (live) => live.adminAnnounceClose())).toEqual({ closed: false });
    // The spent pointer is cleared — a repeat close doesn't retry the dead ts.
    expect(await withRoom(stub, (live) => live.adminAnnounceClose())).toEqual({ closed: false });
  });
});

describe("CoworkingRoom — stale-session alarm", () => {
  it("force-ends a still-active session when the alarm fires", async () => {
    const stub = room("a1");
    await send(stub, event("meeting.started", "uuid-1"));

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(port.lastUpdateJson()).toContain("session has ended");
    expect((await sessions(stub))[0]?.status).toBe("ended");
  });
});

describe("CoworkingRoom — event serialization (ADR 0003)", () => {
  /** Park the DO inside its next channel `post` / `update`; `release` lets it continue. */
  function holdChannel(kind: "posts" | "updates") {
    let release!: () => void;
    port.hold[kind] = new Promise<void>((resolve) => (release = resolve));
    return release;
  }
  /** Wait until the DO has entered its `n`th `post` / `update` (i.e. it's parked there). */
  const parkedAt = (kind: "posts" | "updates", n: number) =>
    vi.waitFor(() => expect(port.attempts[kind]).toBe(n));
  /** Wait until the DO holds `n` queued/running items — the RPC fired while parked has reached `enqueue`. */
  const queued = (stub: RoomStub, n: number) =>
    vi.waitFor(async () =>
      expect(await runInDurableObject(stub, (i) => (i as CoworkingRoom).queueDepth)).toBe(n),
    );

  it("records a join that arrives while meeting.started is still posting the open card", async () => {
    const stub = room("q1");
    const release = holdChannel("posts");

    // The host's join webhook lands ~40 ms after meeting.started — mid-post (2026-09-17 logs).
    const started = send(stub, event("meeting.started", "uuid-1"));
    await parkedAt("posts", 1);
    const joined = send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "Ada" }),
    );
    await queued(stub, 2);
    expect(await participants(stub)).toHaveLength(0); // still parked — the join is queued, not dropped
    release();
    await Promise.all([started, joined]);

    expect(await participants(stub)).toHaveLength(1);
    expect(port.lastUpdateJson()).toContain("Ada");
  });

  it("does not let a join that arrives while meeting.ended is closing overwrite the ended card", async () => {
    const stub = room("q2");
    await send(stub, event("meeting.started", "uuid-1"));
    await send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p1", user_name: "Ada" }),
    );

    const release = holdChannel("updates");
    const ended = send(stub, event("meeting.ended", "uuid-1"));
    await parkedAt("updates", 2); // #1 was Ada's presence edit; #2 is the ended card
    const lateJoin = send(
      stub,
      event("meeting.participant_joined", "uuid-1", { user_id: "p2", user_name: "Bob" }),
    );
    await queued(stub, 2);
    release();
    await Promise.all([ended, lateJoin]);

    expect((await sessions(stub))[0]?.status).toBe("ended");
    expect(await participants(stub)).toHaveLength(0);
    // The ended card is the last edit — the late join was dropped, not rendered over it.
    expect(port.lastUpdateJson()).toContain("session has ended");
    expect(port.lastUpdateJson()).not.toContain("Bob");
  });
});
