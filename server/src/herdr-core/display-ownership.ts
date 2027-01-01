import type { CollaborationDisplayOwner } from "../../../shared/protocol/generated";

/** A participant identifies one page. A disconnected owner can return on the same device. */
export type SocketIdentity = {
  participantId: string;
  /** Private device key; never sent to browsers. */
  deviceKey: string;
};

export type DisplayOwner = CollaborationDisplayOwner;

export type DisplayController = SocketIdentity & {
  socket?: object;
  /** Check live attachment permissions again when the owner leaves. */
  canInherit?: () => boolean;
};
type Controller = DisplayController;
type Candidate = Controller & {
  order: number;
  /** When a person last typed here. */
  usedAt?: number;
};
type Grid = { cols: number; rows: number };
type Pane = {
  // Insertion order is explicit activity order, independent of wall clocks.
  controllers: Map<string, Candidate>;
  owner: Candidate;
  /** The grid the owner last gave the pane. */
  grid?: Grid;
  since: number;
  expiry?: ReturnType<typeof setTimeout>;
};

const MAX_PANE_ID_LENGTH = 256;
const MAX_OWNERS = 512;
/** A controller that typed this recently keeps the pane when another opens it. */
const IN_USE_MS = 15_000;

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
    graceMs?: number;
    onChange?: (owners: DisplayOwner[]) => void;
    /** A pane lost its owner with no successor. */
    onVacate?: (paneId: string, participantId: string) => void;
  } = {},
) {
  const now = () => options.now?.() ?? Date.now();
  const graceMs = options.graceMs ?? 600_000;
  let claimOrder = 0;
  const panes = new Map<string, Pane>();
  const listeners = new Set<(paneId: string) => void>();

  function publicOwner(paneId: string, pane: Pane): DisplayOwner {
    return {
      pane_id: paneId,
      participant_id: pane.owner.participantId,
      // Pins are gone; native clients still decode the field.
      pinned: false,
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

  function remove(id: string) {
    const pane = panes.get(id);
    if (!pane) return;
    clearTimeout(pane.expiry);
    panes.delete(id);
    changed(id);
    options.onVacate?.(id, pane.owner.participantId);
  }

  /** Attached to the pane and typing in it, not merely left open. */
  const inUse = ({ usedAt, socket, canInherit }: Candidate) =>
    !!socket &&
    canInherit?.() !== false &&
    usedAt !== undefined &&
    now() - usedAt < IN_USE_MS;

  /**
   * `take` is input or an explicit request, `open` a person opening the pane,
   * which leaves it to a controller using it now, and `join` a page that
   * reattached by itself, which only resumes its own device's claim.
   */
  function claim(
    id: string,
    who: Controller,
    mode: "take" | "open" | "join" = "take",
  ): DisplayOwner | null {
    const current = panes.get(id);
    const key = who.participantId;
    const same = current?.owner.participantId === key;
    if (mode === "open" && current && !same && inUse(current.owner))
      return publicOwner(id, current);
    if (mode === "join") {
      // Resuming an existing controller is never a new activity or a
      // fallback claim on an empty pane, even after the grace deadline.
      if (!current) return null;
      if (
        !same &&
        (current.owner.socket || current.owner.deviceKey !== who.deviceKey)
      )
        return publicOwner(id, current);
    }
    if (!current && panes.size >= MAX_OWNERS) {
      const oldest = panes.keys().next().value;
      if (oldest !== undefined) remove(oldest);
    }
    clearTimeout(current?.expiry);
    const controllers = current?.controllers ?? new Map<string, Candidate>();
    const candidate: Candidate = {
      ...who,
      usedAt: controllers.get(key)?.usedAt,
      order: mode === "join" && current ? current.owner.order : ++claimOrder,
    };
    controllers.delete(key);
    controllers.set(key, candidate);
    const pane: Pane = {
      controllers,
      owner: candidate,
      grid: current?.grid,
      since: current && (same || mode === "join") ? current.since : now(),
    };
    panes.set(id, pane);
    if (!same || current.owner.socket !== who.socket) changed(id);
    return publicOwner(id, pane);
  }

  // Only an explicit View can promote a previously active, still attached
  // controller. Losing a transport drops all socket references immediately.
  function disconnect(leaving: (who: Controller) => boolean) {
    for (const [id, pane] of panes) {
      for (const [key, candidate] of pane.controllers) {
        if (!leaving(candidate)) continue;
        pane.controllers.delete(key);
        if (pane.owner !== candidate) continue;
        const { participantId, deviceKey, order } = candidate;
        pane.owner = { participantId, deviceKey, order };
        pane.expiry = setTimeout(() => {
          if (panes.get(id) === pane) remove(id);
        }, graceMs);
        pane.expiry.unref?.();
      }
    }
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
    forgetPane: remove,
    subscribe(listener: (paneId: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    permits,
    claim,
    /** The owner applied this grid. */
    sized(id: string, grid: Grid) {
      const pane = panes.get(id);
      if (pane) pane.grid = grid;
    },
    /** Whether the current owner has already sized this pane at least once. */
    hasGrid(id: string): boolean {
      return !!panes.get(id)?.grid;
    },
    /**
     * The grid this page (or this disconnected device returning with a fresh
     * participant id) left the pane at, while it still owns it.
     */
    leftGrid(id: string, who: SocketIdentity): Grid | undefined {
      const pane = panes.get(id);
      if (!pane?.grid) return undefined;
      if (
        pane.owner.participantId === who.participantId ||
        (!pane.owner.socket && pane.owner.deviceKey === who.deviceKey)
      ) {
        return pane.grid;
      }
      return undefined;
    },
    /** Snapshot the current owner so a closed pane can hand control to a sibling. */
    snapshotOwner(id: string): Controller | null {
      const pane = panes.get(id);
      if (!pane) return null;
      const { participantId, deviceKey, socket } = pane.owner;
      return { participantId, deviceKey, ...(socket ? { socket } : {}) };
    },
    /**
     * Claim a newly created pane for the socket that created it, leaving its
     * grid unset so its first attach applies the creator's viewport.
     */
    claimCreated(id: string, who: Controller): DisplayOwner | null {
      const existing = panes.get(id);
      if (existing) return publicOwner(id, existing);
      return claim(id, who, "take");
    },
    /**
     * Carry tab control across `pane.close` onto a surviving sibling pane that
     * has no owner of its own yet.
     */
    inherit(targetId: string, owner: Controller): boolean {
      if (panes.has(targetId)) return false;
      claim(targetId, owner, "take");
      if (!owner.socket) {
        const pane = panes.get(targetId);
        if (pane) {
          pane.controllers.delete(owner.participantId);
          pane.expiry = setTimeout(() => {
            if (panes.get(targetId) === pane) remove(targetId);
          }, graceMs);
          pane.expiry.unref?.();
        }
      }
      return true;
    },
    /** A person typed here. */
    used(id: string, who: SocketIdentity) {
      const candidate = panes.get(id)?.controllers.get(who.participantId);
      if (candidate) candidate.usedAt = now();
    },
    /** A follower must withdraw too, or a later release would promote it. */
    release(id: string, who: Controller, automatic = false): boolean {
      const pane = panes.get(id);
      if (!pane || automatic) return false;
      const candidate = pane.controllers.get(who.participantId);
      if (
        !candidate ||
        (who.socket && candidate.socket && who.socket !== candidate.socket)
      )
        return false;
      pane.controllers.delete(who.participantId);
      if (candidate !== pane.owner) return false;
      const next = Array.from(pane.controllers.values())
        .reverse()
        .find((other) => other.canInherit?.() !== false);
      if (!next) remove(id);
      else {
        pane.owner = next;
        pane.since = now();
        changed(id);
      }
      return true;
    },
    forgetSocket(socket: object) {
      disconnect((who) => who.socket === socket);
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
      for (const pane of panes.values()) clearTimeout(pane.expiry);
      panes.clear();
    },
  };
}

export type DisplayOwnership = ReturnType<typeof createDisplayOwnership>;
