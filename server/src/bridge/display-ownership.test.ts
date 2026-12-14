import { describe, expect, jest, test } from "bun:test";
import {
  createDisplayOwnership,
  validDisplayPaneId,
} from "./display-ownership";

const ipad = { participantId: "web-ipad", deviceKey: "device:ipad" };
const ipadReloaded = { participantId: "web-ipad-2", deviceKey: "device:ipad" };
const phone = { participantId: "web-phone", deviceKey: "device:phone" };

function ownership() {
  const changes: unknown[] = [];
  let now = 1_000;
  const display = createDisplayOwnership({
    now: () => now,
    onChange: (owners) => changes.push(owners),
  });
  return { display, changes, advance: (ms: number) => (now += ms) };
}

describe("display ownership", () => {
  test("panes without an owner stay unrestricted", () => {
    const { display } = ownership();
    expect(display.active()).toBe(false);
    expect(display.permits("p1", phone)).toBe(true);
    expect(display.permits(null, null)).toBe(true);
  });

  test("a pinned device alone sizes the pane, across reloads", () => {
    const { display, changes } = ownership();
    display.claim("p1", ipad, true);
    expect(display.active()).toBe(true);
    expect(display.permits("p1", phone)).toBe(false);
    expect(display.permits("p1", null)).toBe(false);
    expect(display.permits("p2", phone)).toBe(true);
    expect(display.permits("p1", ipad)).toBe(true);
    // A reloaded page of the same device keeps the pin and becomes its face.
    expect(display.permits("p1", ipadReloaded)).toBe(false);
    expect(display.owner("p1")?.participant_id).toBe("web-ipad");
    display.claim("p1", ipadReloaded, false, "automatic");
    expect(display.permits("p1", ipadReloaded)).toBe(true);
    expect(display.owner("p1")?.pinned).toBe(true);
    expect(display.owner("p1")?.participant_id).toBe("web-ipad-2");
    expect(changes).toHaveLength(2);
  });

  test("disconnect grace is device-scoped and expiry never promotes a passive viewer", () => {
    jest.useFakeTimers();
    const display = createDisplayOwnership({ graceMs: 100 });
    try {
      const socket = {};
      display.claim("p1", phone, false);
      display.claim("p1", { ...ipad, socket }, false);
      display.claim("p2", { ...ipad, socket }, true);
      display.forgetSocket(socket);
      expect(display.permits("p1", ipad)).toBe(false);
      jest.advanceTimersByTime(99);
      display.claim("p1", phone, false, "join");
      expect(display.owner("p1")?.participant_id).toBe(ipad.participantId);
      const replacement = {};
      display.claim(
        "p1",
        { ...ipadReloaded, socket: replacement },
        false,
        "join",
      );
      jest.advanceTimersByTime(100);
      expect(display.permits("p1", ipadReloaded, replacement)).toBe(true);
      display.forgetSocket(replacement);
      jest.advanceTimersByTime(100);
      expect(display.owner("p1")).toBeNull();
      expect(display.claim("p1", ipad, false, "join")).toBeNull();
      expect(display.owner("p2")?.pinned).toBe(true);
      display.claim("p1", phone, false, "automatic");
      expect(display.permits("p1", phone)).toBe(true);
    } finally {
      display.clear();
      jest.useRealTimers();
    }
  });

  test("overriding a disconnected pin leaves no permanent owner", () => {
    const { display } = ownership();
    const socket = {};
    display.claim("p1", { ...ipad, socket }, true);
    display.forgetSocket(socket);
    expect(display.pinned("p1")).toBe(true);
    display.unpin("p1");
    expect(display.owner("p1")).toBeNull();
  });

  test("taking the display replaces the pinned device", () => {
    const { display, advance } = ownership();
    display.claim("p1", ipad, true);
    advance(500);
    const taken = display.claim("p1", phone, false);
    expect(taken).toEqual({
      pane_id: "p1",
      participant_id: "web-phone",
      pinned: false,
      since_unix_ms: 1_500,
    });
    expect(display.permits("p1", ipad)).toBe(false);
    expect(display.permits("p1", phone)).toBe(true);
  });

  test("only the owning device may release", () => {
    const { display } = ownership();
    display.claim("p1", ipad, true);
    expect(display.release("p1", phone)).toBe(false);
    expect(display.release("p1", ipadReloaded)).toBe(false);
    expect(display.release("p1", ipad)).toBe(true);
    expect(display.active()).toBe(false);
    expect(display.release("p1", ipad)).toBe(false);
  });

  test("snapshots carry the public owner list without device keys", () => {
    const { display } = ownership();
    display.claim("p1", ipad, true);
    const annotated: unknown = display.annotate({
      participants: [],
      pane_claims: [],
    });
    expect(annotated).toEqual({
      participants: [],
      pane_claims: [],
      display_owners: [
        {
          pane_id: "p1",
          participant_id: "web-ipad",
          pinned: true,
          since_unix_ms: 1_000,
        },
      ],
    });
    expect(JSON.stringify(annotated)).not.toContain("device:ipad");
    expect(display.annotate(null)).toBeNull();
    expect(display.annotate({ other: true })).toEqual({ other: true });
  });

  test("repeating the same claim does not re-announce it", () => {
    const { display, changes } = ownership();
    display.claim("p1", ipad, true);
    display.claim("p1", ipad, true);
    expect(changes).toHaveLength(1);
  });

  test("last active page wins within a device and release promotes in activity order", () => {
    const { display } = ownership();
    display.claim("p1", ipad, false);
    display.claim("p1", phone, false);
    display.claim("p1", ipad, false);
    display.claim("p1", ipadReloaded, false);
    expect(display.permits("p1", ipad)).toBe(false);
    expect(display.release("p1", ipad)).toBe(false);
    display.release("p1", ipadReloaded);
    expect(display.owner("p1")?.participant_id).toBe(phone.participantId);
    display.release("p1", phone);
    expect(display.owner("p1")).toBeNull();
  });

  test("pins survive background, reconnect and automatic takes until explicit override", () => {
    const { display } = ownership();
    display.claim("p1", ipad, true);
    display.release("p1", ipad, true);
    display.claim("p1", phone, false, "automatic");
    expect(display.owner("p1")?.pinned).toBe(true);
    display.claim("p1", ipadReloaded, false, "automatic");
    expect(display.owner("p1")?.participant_id).toBe(
      ipadReloaded.participantId,
    );
    display.claim("p1", phone, false);
    display.claim("p1", ipadReloaded, false, "join");
    expect(display.owner("p1")?.participant_id).toBe(phone.participantId);
    display.release("p1", phone);
    expect(display.owner("p1")?.participant_id).toBe(
      ipadReloaded.participantId,
    );
  });

  test("late close and legacy automatic release never hand off", () => {
    const { display } = ownership();
    const socket = {};
    display.claim("p1", ipad, false);
    display.claim("p1", { ...phone, socket }, false);
    const replacement = { ...phone, socket: {} };
    display.claim("p1", replacement, false, "join");
    display.forgetSocket(socket);
    display.release("p1", replacement, true);
    expect(display.permits("p1", phone, replacement.socket)).toBe(true);
  });

  test("passive joins never outrank explicit activity", () => {
    const { display } = ownership();
    display.claim("p1", ipad, false);
    display.claim("p1", phone, false);
    display.claim("p1", ipadReloaded, false, "join");
    display.release("p1", phone);
    expect(display.owner("p1")?.participant_id).toBe(ipad.participantId);
    display.forgetPane("p1");
    expect(display.list()).toEqual([]);
  });

  test("passive reconnect and handoff preserve split geometry order", () => {
    const { display } = ownership();
    display.claim("left", ipad, false);
    const first = display.priority("left");
    display.claim("right", phone, false);
    display.claim("left", phone, false);
    expect(display.priority("left")).toBeGreaterThan(display.priority("right"));
    display.claim("left", ipad, false, "join");
    display.release("left", phone);
    expect(display.priority("left")).toBe(first);
    expect(display.priority("right")).toBeGreaterThan(first);
  });

  test("validates pane ids", () => {
    expect(validDisplayPaneId("p1")).toBe("p1");
    expect(validDisplayPaneId("")).toBeNull();
    expect(validDisplayPaneId(7)).toBeNull();
    expect(validDisplayPaneId("x".repeat(257))).toBeNull();
  });
});
