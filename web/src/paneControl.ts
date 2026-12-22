import { t } from "./i18n";
import type { ConnectionClient } from "./api";
import { type CollaborationSnapshot, collaborationNow } from "./collaboration";

/** The device that controls (and sizes) the pane, as this page sees it. */
export type PaneDisplayOwner = {
  participantId: string;
  mine: boolean;
  /** "Person (device)", or null when the owner has no live page. */
  name: string | null;
  /** The owner has a visible page (it is displaying the pane now). */
  active: boolean;
};

/**
 * A pane has one controller, which types into it and sizes it, and any
 * number of viewers, which follow its grid. Input here makes this page the
 * controller; looking never does.
 */
export type PaneControlState = {
  /** This is a viewer role, or a different person controls the pane. */
  viewOnly: boolean;
  /** The caller is a viewer of this workspace and cannot take control. */
  readOnly: boolean;
  ownsInput: boolean;
  /** This page controls the pane; the bridge may still tell it to follow. */
  canResize: boolean;
  ownerName: string | null;
  /** On this browser's clock; 0 when taking control is not held off. */
  protectedUntil: number;
  /** Set while the pane has a controller; only it sizes the pane. */
  display: PaneDisplayOwner | null;
};

function participantLabel(
  snapshot: CollaborationSnapshot | null,
  participantId: string,
): string | null {
  const participant = snapshot?.participants.find(
    (item) => item.participant_id === participantId,
  );
  if (!participant) return null;
  // Name the device too: the owner may be this person on another device.
  const device = participant.device_id
    ? snapshot?.devices?.[participant.device_id]?.name
    : undefined;
  return device
    ? `${participant.display_name} (${device})`
    : participant.display_name;
}

function displayOwnerState(
  snapshot: CollaborationSnapshot | null,
  paneId: string | undefined,
  participantId: string,
): PaneDisplayOwner | null {
  const owner = snapshot?.display_owners?.find(
    (item) => item.pane_id === paneId,
  );
  if (!owner) return null;
  const participants = snapshot?.participants ?? [];
  const ownerParticipant = participants.find(
    (item) => item.participant_id === owner.participant_id,
  );
  return {
    participantId: owner.participant_id,
    mine: participantId === owner.participant_id,
    name: participantLabel(snapshot, owner.participant_id),
    active: ownerParticipant?.activity === "active",
  };
}

/** `now` is this browser's clock; the snapshot carries the server's offset. */
export function paneControlState(
  snapshot: CollaborationSnapshot | null,
  paneId: string | undefined,
  participantId: string,
  now = Date.now(),
  options: {
    readOnly?: boolean;
    overridesProtection?: boolean;
    personId?: string | null;
  } = {},
): PaneControlState {
  // Deadlines are on the server's clock: a browser clock that runs ahead
  // would drop a live claim early, one that runs behind would keep a dead one.
  const serverNow = collaborationNow(snapshot, now);
  const claim = snapshot?.pane_claims.find(
    (item) => item.pane_id === paneId && item.expires_at_unix_ms > serverNow,
  );
  const ownsInput = claim?.participant_id === participantId;
  const display = displayOwnerState(snapshot, paneId, participantId);
  const owner = claim
    ? snapshot?.participants.find(
        (item) => item.participant_id === claim.participant_id,
      )
    : undefined;
  // One writer per pane: the claim holder, or this person's other pages.
  const samePerson =
    !!options.personId && owner?.person_id === options.personId;
  const heldByOther = !!claim && !ownsInput && !samePerson;
  const readOnly = options.readOnly === true;
  const viewOnly = readOnly || heldByOther;
  return {
    viewOnly,
    readOnly,
    ownsInput,
    canResize: !viewOnly && display?.mine === true,
    ownerName: claim
      ? (participantLabel(snapshot, claim.participant_id) ??
        t("Another collaborator"))
      : null,
    protectedUntil:
      // Protection guards against other people, not this person's windows.
      claim && !ownsInput && !samePerson && !options.overridesProtection
        ? Math.max(
            0,
            (claim.protected_until_unix_ms ?? 0) -
              (snapshot?.clock_offset_ms ?? 0),
          )
        : 0,
    display,
  };
}

/** Input takes control of a pane another page of this person holds, or none. */
export function shouldTakeControl(access: PaneControlState) {
  return !access.viewOnly && !access.display?.mine;
}

/** One gesture can report several inputs: take control once. */
export function controlInteraction(take: () => Promise<void>) {
  let pending = false;
  return () => {
    if (pending) return;
    pending = true;
    void take()
      .catch(() => {})
      .finally(() => {
        pending = false;
      });
  };
}

/**
 * Typing, IME, paste and keys sent to the pane take control of it: looking
 * at or focusing a pane does not, so viewing never resizes it. Clicks and
 * scrolls count only once they reach the program (isMousePressReport and
 * paneControlClient).
 */
export function listenForPaneActivity(
  target: EventTarget,
  take: () => void,
  ignoreKey: (event: KeyboardEvent) => boolean,
) {
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  for (const event of ["beforeinput", "compositionstart", "paste"])
    target.addEventListener(event, take, options);
  target.addEventListener(
    "keydown",
    (event) => {
      if (!ignoreKey(event as KeyboardEvent)) take();
    },
    options,
  );
  return () => listeners.abort();
}

/** Methods that actually write to the pane, including mouse reports. */
const paneInput = new Set([
  "terminal.input",
  "terminal.key",
  "terminal.remote_mic",
  "shell.submit",
  "pane.send_input",
  "pane.send_text",
  "pane.paste",
  "pane.send_key",
  "pane.send_keys",
]);

export function assertPaneInputAllowed(access: PaneControlState) {
  if (access.viewOnly)
    throw new Error(
      t("This terminal is view only. Take control to type here."),
    );
}

// Not an authentication boundary: the bridge enforces control itself, and
// skipping here saves RPCs. Keep every input path (IME, shortcuts, paste and
// composer) on one gate.
export function paneControlClient(
  client: ConnectionClient,
  read: () => PaneControlState,
  /**
   * Where a read-only viewer's history scrolling goes: Herdr keeps one
   * history position per pane, shared by everyone watching it, so viewers
   * browse a local copy instead of moving it.
   */
  localScroll: () => ((params: Record<string, unknown>) => void) | null = () =>
    null,
  /** Makes this page the pane's controller, unless it already is. */
  takeControl?: () => void,
  /** Whether the program, not the local scrollback, receives scrolls now. */
  programScrolls: () => boolean = () => false,
): ConnectionClient {
  return {
    connectionId: client.connectionId,
    generation: client.generation,
    serverRuntimeGeneration: client.serverRuntimeGeneration,
    isCurrent: () => client.isCurrent(),
    acceptsServerGeneration: (value) => client.acceptsServerGeneration(value),
    supports: (capability) => client.supports?.(capability) === true,
    transportEpoch: () => client.transportEpoch?.() ?? 0,
    // One-way messages carry no input; they pass every gate below.
    notify: (method, params) => client.notify?.(method, params) === true,
    sendBinary: (bytes) => client.sendBinary?.(bytes) === true,
    async call(method, params, timeout) {
      const access = read();
      const input = paneInput.has(method);
      if (
        input ||
        method === "shell.complete" ||
        method === "shell.history" ||
        (method === "shell.subscribe" && params?.enabled !== false)
      ) {
        assertPaneInputAllowed(access);
        // terminal.input also carries the terminal's automatic replies, so
        // the user's own keys and clicks take control where they happen.
        if (input && method !== "terminal.input") takeControl?.();
      }
      const maySize = access.canResize && !globalThis.document?.hidden;
      if (
        (!maySize && method === "terminal.resize") ||
        ((access.viewOnly || !maySize) && method === "terminal.focus")
      ) {
        return { ok: true, skipped: true };
      }
      if (access.readOnly && method === "terminal.scroll") {
        localScroll()?.(params ?? {});
        return { ok: true, local: true };
      }
      if (access.viewOnly && method === "terminal.scroll") {
        return client.call(method, { ...params, source: "history" }, timeout);
      }
      if (
        method === "terminal.scroll" &&
        params?.source !== "history" &&
        programScrolls()
      )
        takeControl?.();
      if (method === "terminal.attach") {
        // Opening a pane never takes control: it only resumes this device's
        // own claim, at the grid it left.
        const join = !access.viewOnly && !globalThis.document?.hidden;
        return client.call(
          method,
          join
            ? { ...params, display: "join", preserve_size: false }
            : { ...params, preserve_size: !maySize },
          timeout,
        );
      }
      return client.call(method, params, timeout);
    },
  };
}
