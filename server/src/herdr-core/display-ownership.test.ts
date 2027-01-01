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

  test("the controlling page alone sizes the pane", () => {
    const { display } = ownership();
    display.claim("p1", ipad);
    expect(display.active()).toBe(true);
    expect(display.permits("p1", phone)).toBe(false);
    expect(display.permits("p1", null)).toBe(false);
    expect(display.permits("p2", phone)).toBe(true);
    expect(display.permits("p1", ipad)).toBe(true);
    // Another page of the same device follows until it takes control.
    expect(display.permits("p1", ipadReloaded)).toBe(false);
    display.claim("p1", ipadReloaded);
    expect(display.owner("p1")?.participant_id).toBe("web-ipad-2");
  });

  test("disconnect grace is device-scoped and expiry never promotes a passive viewer", () => {
    jest.useFakeTimers();
    const display = createDisplayOwnership({ graceMs: 100 });
    try {
      const socket = {};
      display.claim("p1", phone);
      display.claim("p1", { ...ipad, socket });
      display.forgetSocket(socket);
      expect(display.permits("p1", ipad)).toBe(false);
      jest.advanceTimersByTime(99);
      display.claim("p1", phone, "join");
      expect(display.owner("p1")?.participant_id).toBe(ipad.participantId);
      const replacement = {};
      display.claim("p1", { ...ipadReloaded, socket: replacement }, "join");
      jest.advanceTimersByTime(100);
      expect(display.permits("p1", ipadReloaded, replacement)).toBe(true);
      display.forgetSocket(replacement);
      jest.advanceTimersByTime(100);
      expect(display.owner("p1")).toBeNull();
      expect(display.claim("p1", ipad, "join")).toBeNull();
      display.claim("p1", phone);
      expect(display.permits("p1", phone)).toBe(true);
    } finally {
      display.clear();
      jest.useRealTimers();
    }
  });

  test("taking control replaces the controller", () => {
    const { display, advance } = ownership();
    display.claim("p1", ipad);
    advance(500);
    const taken = display.claim("p1", phone);
    expect(taken).toEqual({
      pane_id: "p1",
      participant_id: "web-phone",
      pinned: false,
      since_unix_ms: 1_500,
    });
    expect(display.permits("p1", ipad)).toBe(false);
    expect(display.permits("p1", phone)).toBe(true);
  });

  test("opening a pane leaves it to a controller typing in it now", () => {
    const { display, advance } = ownership();
    let attached = true;
    const socket = {};
    const desk = { ...ipad, socket, canInherit: () => attached };
    const opens = () =>
      display.claim("p1", phone, "open")?.participant_id ===
      phone.participantId;
    // Fitted there but never typed in.
    display.claim("p1", desk);
    expect(opens()).toBe(true);

    display.claim("p1", desk);
    display.used("p1", ipad);
    advance(14_999);
    expect(opens()).toBe(false);
    expect(display.permits("p1", ipad, socket)).toBe(true);
    advance(1);
    expect(opens()).toBe(true);

    // It left the pane, or its connection.
    display.claim("p1", desk);
    display.used("p1", ipad);
    attached = false;
    expect(opens()).toBe(true);
    attached = true;
    display.claim("p1", desk);
    display.used("p1", ipad);
    display.forgetSocket(socket);
    expect(opens()).toBe(true);
    // A vacant pane.
    display.forgetPane("p1");
    expect(opens()).toBe(true);
    display.clear();
  });

  test("only the owning device may release", () => {
    const { display } = ownership();
    display.claim("p1", ipad);
    expect(display.release("p1", phone)).toBe(false);
    expect(display.release("p1", ipadReloaded)).toBe(false);
    expect(display.release("p1", ipad)).toBe(true);
    expect(display.active()).toBe(false);
    expect(display.release("p1", ipad)).toBe(false);
  });

  test("snapshots carry the public owner list without device keys", () => {
    const { display } = ownership();
    display.claim("p1", ipad);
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
          pinned: false,
          since_unix_ms: 1_000,
        },
      ],
    });
    expect(JSON.stringify(annotated)).not.toContain("device:ipad");
    expect(display.annotate(null)).toBeNull();
    expect(display.annotate({ other: true })).toEqual({ other: true });
  });

  test("reports an owner that leaves no successor, never a handoff", () => {
    const vacated: string[][] = [];
    const display = createDisplayOwnership({
      onVacate: (...args) => vacated.push(args),
    });
    display.claim("p1", ipad);
    display.claim("p1", phone);
    display.release("p1", phone);
    expect(vacated).toEqual([]);
    display.forgetPane("p1");
    display.forgetPane("p1");
    expect(vacated).toEqual([["p1", ipad.participantId]]);
  });

  test("repeating the same claim does not re-announce it", () => {
    const { display, changes } = ownership();
    display.claim("p1", ipad);
    display.claim("p1", ipad);
    expect(changes).toHaveLength(1);
  });

  test("last active page wins within a device and release promotes in activity order", () => {
    const { display } = ownership();
    display.claim("p1", ipad);
    display.claim("p1", phone);
    display.claim("p1", ipad);
    display.claim("p1", ipadReloaded);
    expect(display.permits("p1", ipad)).toBe(false);
    expect(display.release("p1", ipad)).toBe(false);
    display.release("p1", ipadReloaded);
    expect(display.owner("p1")?.participant_id).toBe(phone.participantId);
    display.release("p1", phone);
    expect(display.owner("p1")).toBeNull();
  });

  test("late close and legacy automatic release never hand off", () => {
    const { display } = ownership();
    const socket = {};
    display.claim("p1", ipad);
    display.claim("p1", { ...phone, socket });
    const replacement = { ...phone, socket: {} };
    display.claim("p1", replacement, "join");
    display.forgetSocket(socket);
    display.release("p1", replacement, true);
    expect(display.permits("p1", phone, replacement.socket)).toBe(true);
  });

  test("passive joins never outrank explicit activity", () => {
    const { display } = ownership();
    display.claim("p1", ipad);
    display.claim("p1", phone);
    display.claim("p1", ipadReloaded, "join");
    display.release("p1", phone);
    expect(display.owner("p1")?.participant_id).toBe(ipad.participantId);
    display.forgetPane("p1");
    expect(display.list()).toEqual([]);
  });

  test("passive reconnect and handoff preserve split geometry order", () => {
    const { display } = ownership();
    display.claim("left", ipad);
    const first = display.priority("left");
    display.claim("right", phone);
    display.claim("left", phone);
    expect(display.priority("left")).toBeGreaterThan(display.priority("right"));
    display.claim("left", ipad, "join");
    display.release("left", phone);
    expect(display.priority("left")).toBe(first);
    expect(display.priority("right")).toBeGreaterThan(first);
  });

  test("returning disconnected device keeps leftGrid and tab close inherits ownership", () => {
    const { display } = ownership();
    const socket = {};
    display.claim("p1", { ...phone, socket });
    display.sized("p1", { cols: 46, rows: 30 });
    expect(display.hasGrid("p1")).toBe(true);
    // While live on another page, a different participant on the same device
    // does not inherit leftGrid.
    const phoneNewTab = {
      participantId: "phone-2",
      deviceKey: phone.deviceKey,
    };
    expect(display.leftGrid("p1", phoneNewTab)).toBeUndefined();
    // Once disconnected (closed tab / PWA reload), the returning device matches
    // leftGrid so a slight viewport delta refits instead of forfeiting control.
    display.forgetSocket(socket);
    expect(display.leftGrid("p1", phoneNewTab)).toEqual({ cols: 46, rows: 30 });

    // Closing a controlled pane hands ownership to a surviving sibling pane
    // with an unset grid so its first attach applies the controller's viewport.
    const owner = display.snapshotOwner("p1");
    expect(owner).not.toBeNull();
    display.forgetPane("p1");
    expect(display.inherit("p2", owner!)).toBe(true);
    expect(display.owner("p2")?.participant_id).toBe(phone.participantId);
    expect(display.hasGrid("p2")).toBe(false);

    // Newly created panes start claimed by their creator with grid unset.
    display.claimCreated("p3", ipad);
    expect(display.owner("p3")?.participant_id).toBe(ipad.participantId);
    expect(display.hasGrid("p3")).toBe(false);
  });

  test("validates pane ids", () => {
    expect(validDisplayPaneId("p1")).toBe("p1");
    expect(validDisplayPaneId("")).toBeNull();
    expect(validDisplayPaneId(7)).toBeNull();
    expect(validDisplayPaneId("x".repeat(257))).toBeNull();
  });
});
