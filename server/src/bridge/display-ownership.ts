import type { CollaborationDisplayOwner } from "../../../shared/protocol/generated";

/** A participant identifies one page. Only pins belong to the device. */
export type SocketIdentity = {
  participantId: string;
  /** Private device key; never sent to browsers. */
  deviceKey: string;
};

export type DisplayOwner = CollaborationDisplayOwner;

type Controller = SocketIdentity & {
  socket?: object;
  /** Check live attachment permissions again when the owner leaves. */
  canInherit?: () => boolean;
};
type Candidate = Controller & { order: number };
type Pane = {
  // Insertion order is explicit activity order, independent of wall clocks.
  controllers: Map<string, Candidate>;
  owner: Candidate;
  pinned: boolean;
  since: number;
};

const MAX_PANE_ID_LENGTH = 256;
const MAX_OWNERS = 512;

export function validDisplayPaneId(value: unknown): string | null {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PANE_ID_LENGTH
    ? value
    : null;
}

export function createDisplayOwnership(
  options: {
    now?: () => number;
    onChange?: (owners: DisplayOwner[]) => void;
  } = {},
) {
  const now = () => options.now?.() ?? Date.now();
  let claimOrder = 0;
  const panes = new Map<string, Pane>();
  const listeners = new Set<(paneId: string) => void>();

  function publicOwner(paneId: string, pane: Pane): DisplayOwner {
    return {
      pane_id: paneId,
      participant_id: pane.owner.participantId,
      pinned: pane.pinned,
      since_unix_ms: pane.since,
    };
  }
  const list = () =>
    Array.from(panes, ([id, pane]) => publicOwner(id, pane)).sort((a, b) =>
      a.pane_id.localeCompare(b.pane_id),
    );

  function changed(id: string) {
    options.onChange?.(list());
    for (const listener of listeners) listener(id);
  }

  function claim(
    id: string,
    who: Controller,
    pinned: boolean,
    mode: "explicit" | "automatic" | "join" = "explicit",
  ): DisplayOwner {
    const current = panes.get(id);
    let controllers = current?.controllers ?? new Map<string, Candidate>();
    const key = who.participantId;
    // Passive reconnects and handoffs must not reorder sibling split panes.
    const candidate = {
      ...who,
      order:
        mode === "join" ? (controllers.get(key)?.order ?? 0) : ++claimOrder,
    };
    if (mode !== "join") controllers.delete(key);
    // Restoring a transport is not activity. Keep an existing rank, or
    // place a newly observed passive attachment behind all active pages.
    if (mode === "join" && current && !controllers.has(key)) {
      controllers = new Map([[key, candidate], ...controllers]);
      current.controllers = controllers;
    } else controllers.set(key, candidate);
    if (current && mode !== "explicit") {
      if (current.pinned && current.owner.deviceKey !== who.deviceKey)
        return publicOwner(id, current);
      if (
        mode === "join" &&
        controllers.has(current.owner.participantId) &&
        current.owner.participantId !== key
      )
        return publicOwner(id, current);
      pinned = current.pinned;
    }
    if (!current && panes.size >= MAX_OWNERS) {
      const oldest = panes.keys().next().value;
      if (oldest !== undefined) {
        panes.delete(oldest);
        changed(oldest);
      }
    }
    const same = current?.owner.participantId === key;
    const pane = {
      controllers,
      owner: candidate,
      pinned,
      since: same ? current.since : now(),
    };
    panes.set(id, pane);
    if (
      !same ||
      current.pinned !== pinned ||
      current.owner.socket !== who.socket
    )
      changed(id);
    return publicOwner(id, pane);
  }

  // Remove all expired candidates before picking a successor. A pin can
  // remain dormant when its last page leaves, without retaining the socket.
  function withdraw(
    id: string,
    pane: Pane,
    leaving: (who: Controller) => boolean,
    unpin = false,
  ) {
    for (const [key, candidate] of pane.controllers)
      if (leaving(candidate)) pane.controllers.delete(key);
    if (!leaving(pane.owner)) return false;
    const pinned = pane.pinned && !unpin;
    const next = Array.from(pane.controllers.values())
      .reverse()
      .find(
        (candidate) =>
          (!pinned || candidate.deviceKey === pane.owner.deviceKey) &&
          candidate.canInherit?.() !== false,
      );
    if (next) {
      pane.owner = next;
      pane.pinned = pinned;
      pane.since = now();
    } else if (pinned) {
      pane.owner = {
        participantId: pane.owner.participantId,
        deviceKey: pane.owner.deviceKey,
        order: pane.owner.order,
      };
      return false;
    } else panes.delete(id);
    changed(id);
    return true;
  }

  function forget(leaving: (who: Controller) => boolean) {
    for (const [id, pane] of panes) withdraw(id, pane, leaving);
  }

  function permits(
    id: string | null,
    who: SocketIdentity | null,
    socket?: object,
  ) {
    const pane = id ? panes.get(id) : undefined;
    if (!pane) return true;
    const owner = pane.owner;
    return (
      owner.participantId === who?.participantId &&
      pane.controllers.has(owner.participantId) &&
      (!socket || !owner.socket || owner.socket === socket)
    );
  }

  return {
    active: () => panes.size > 0,
    priority: (id: string) => panes.get(id)?.owner.order ?? 0,
    owner(id: string) {
      const pane = panes.get(id);
      return pane ? publicOwner(id, pane) : null;
    },
    list,
    forgetPane(id: string) {
      if (panes.delete(id)) changed(id);
    },
    subscribe(listener: (paneId: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    permits,
    claim,
    /** A follower must withdraw too, or a later release would promote it. */
    release(id: string, who: Controller, automatic = false): boolean {
      const pane = panes.get(id);
      if (!pane) return false;
      return withdraw(
        id,
        pane,
        (candidate) =>
          candidate.participantId === who.participantId &&
          (!who.socket || !candidate.socket || who.socket === candidate.socket),
        !automatic,
      );
    },
    forgetSocket(socket: object) {
      forget((who) => who.socket === socket);
    },
    forgetParticipant(participantId: unknown) {
      if (typeof participantId === "string")
        forget((who) => who.participantId === participantId);
    },
    observeParticipants(snapshot: unknown) {
      const participants = (snapshot as { participants?: unknown } | null)
        ?.participants;
      if (!Array.isArray(participants) || panes.size === 0) return;
      const present = new Set<string>();
      for (const participant of participants) {
        const id = (participant as { participant_id?: unknown } | null)
          ?.participant_id;
        if (typeof id === "string") present.add(id);
      }
      forget((who) => !present.has(who.participantId));
    },
    annotate<T>(snapshot: T): T {
      if (
        !snapshot ||
        typeof snapshot !== "object" ||
        !Array.isArray((snapshot as { participants?: unknown }).participants)
      )
        return snapshot;
      return { ...snapshot, display_owners: list() } as T;
    },
    clear() {
      panes.clear();
    },
  };
}

export type DisplayOwnership = ReturnType<typeof createDisplayOwnership>;
