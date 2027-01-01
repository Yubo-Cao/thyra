import { t } from "./i18n";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ConnectionClient } from "./api";
import {
  collaborationNow,
  collaborationProfile,
  collaborationSelfIdentity,
  parseDisplayOwners,
  parseSnapshot,
  publishCollaborationSnapshot,
  publishDisplayOwners,
  subscribeCollaborationIdentity,
  subscribeCollaborationSnapshot,
  updateCollaborationPresence,
  type CollaborationSnapshot,
} from "./collaboration";
import { workspaceCan } from "./capabilities";
import {
  shouldTakeControl,
  controlInteraction,
  assertPaneInputAllowed,
  paneControlClient,
  paneControlState,
} from "./paneControl";
import { store, useStoreSelector } from "./store";

export function usePaneControl(
  client: ConnectionClient,
  paneId: string | undefined,
  container: HTMLElement | null,
  online: boolean,
  attachEpoch: number,
) {
  const [snapshot, setSnapshot] = useState<CollaborationSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const scope = `${client.connectionId}:${client.generation}:${client.serverRuntimeGeneration}:${paneId}`;
  useEffect(() => {
    setBusy(false);
    setError("");
  }, [scope]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const participantId = collaborationProfile().participantId;
  const identity = useSyncExternalStore(
    subscribeCollaborationIdentity,
    collaborationSelfIdentity,
  );
  // Without `edit` here (viewers, guests) the page only watches; the bridge
  // refuses input. With `manage` (owners, instance admins) it may take
  // control during another person's protection.
  const workspace = useStoreSelector((state) => {
    const pane = state.panes.find((item) => item.pane_id === paneId);
    return pane
      ? state.workspaces.find((item) => item.workspace_id === pane.workspace_id)
      : undefined;
  });
  useEffect(
    () => subscribeCollaborationSnapshot(client, setSnapshot),
    [client],
  );
  useEffect(() => {
    const claim = snapshot?.pane_claims.find((item) => item.pane_id === paneId);
    if (!claim) return;
    // Deadlines are on the server's clock.
    const serverNow = collaborationNow(snapshot);
    const deadline = Math.min(
      ...[claim.expires_at_unix_ms, claim.protected_until_unix_ms].filter(
        (value): value is number =>
          typeof value === "number" && value > serverNow,
      ),
    );
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      deadline - serverNow + 20,
    );
    return () => clearTimeout(timer);
  }, [snapshot, paneId, now]);
  const access = paneControlState(snapshot, paneId, participantId, Date.now(), {
    readOnly: !!workspace && !workspaceCan(workspace, "edit"),
    overridesProtection: workspaceCan(workspace, "manage"),
    personId:
      identity?.person_id ??
      snapshot?.participants.find((p) => p.participant_id === participantId)
        ?.person_id ??
      null,
  });
  const accessRef = useRef(access);
  accessRef.current = access;
  // Set by the terminal view: opens local history for a read-only viewer.
  const localScroll = useRef<
    ((params: Record<string, unknown>) => void) | null
  >(null);
  const assertInputAllowed = useCallback(() => {
    assertPaneInputAllowed(accessRef.current);
  }, []);
  // Set by the terminal view: whether the program receives scrolls now.
  const programScrolls = useRef<(() => boolean) | null>(null);
  // Set by the terminal view: the grid this device's viewport fits now.
  const viewport = useRef<
    (() => { terminal_id: string; cols: number; rows: number } | null) | null
  >(null);
  const take = useCallback(async () => {
    if (!paneId || !client.isCurrent()) return;
    // A following page sends no resizes. Pipeline the viewport directly ahead
    // of `take` on the ordered WebSocket so taking control completes in one
    // round trip under high latency and moves the grid once, to this screen.
    const size = viewport.current?.();
    const resize = size
      ? client.call("terminal.resize", size).catch(() => undefined)
      : null;
    // The bridge moves the input claim along with the display.
    const result = await client.call("terminal.display", {
      pane_id: paneId,
      action: "take",
    });
    if (resize) await resize;
    const owners = parseDisplayOwners(result?.display_owners);
    if (owners && client.isCurrent()) publishDisplayOwners(client, owners);
  }, [client, paneId]);

  const foreground = useCallback(
    () =>
      online &&
      !document.hidden &&
      !!container?.isConnected &&
      container.getClientRects().length > 0,
    [container, online],
  );

  const takeOverOnInput = useMemo(
    () =>
      controlInteraction(async () => {
        if (foreground() && shouldTakeControl(accessRef.current)) await take();
      }),
    [take, foreground],
  );

  useEffect(() => {
    if (paneId && online && !access.readOnly)
      void updateCollaborationPresence(client, store.get()).catch(() => {});
  }, [client, online, paneId, attachEpoch, access.readOnly]);

  // Keep the guarded client stable so claim updates never recreate the
  // renderer or detach a live terminal.
  const pending = useRef<string | null>(null);
  const takeControl = useCallback(async () => {
    const current = () => currentScope.current === scope && client.isCurrent();
    const access = accessRef.current;
    if (
      !paneId ||
      pending.current === scope ||
      !current() ||
      access.readOnly ||
      access.protectedUntil > Date.now() ||
      !foreground()
    )
      return;
    pending.current = scope;
    setBusy(true);
    setError("");
    try {
      if (access.viewOnly) {
        // Another person controls the pane: ask for it first.
        await updateCollaborationPresence(client, store.get());
        if (!current()) return;
        const result = await client.call("collaboration.claim", {
          pane_id: paneId,
          participant_id: participantId,
          takeover: true,
          protect_ms: 15_000,
        });
        if (!current()) return;
        if (result?.granted !== true)
          throw new Error(
            t(
              "Another collaborator controls this pane. Try again when its protection ends.",
            ),
          );
      }
      await take();
      if (access.viewOnly) {
        const latest = parseSnapshot(await client.call("collaboration.list"));
        if (current() && latest) publishCollaborationSnapshot(client, latest);
      } else {
        void client
          .call("collaboration.list")
          .then((res) => {
            const latest = parseSnapshot(res);
            if (current() && latest)
              publishCollaborationSnapshot(client, latest);
          })
          .catch(() => {});
      }
    } catch (failure) {
      if (current())
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (pending.current === scope) {
        pending.current = null;
        if (currentScope.current === scope) setBusy(false);
      }
    }
  }, [client, paneId, participantId, scope, take, foreground]);
  const takeOverRef = useRef(takeOverOnInput);
  takeOverRef.current = takeOverOnInput;
  const guardedClient = useMemo(
    () =>
      paneControlClient(
        client,
        () => accessRef.current,
        () => localScroll.current,
        () => takeOverRef.current(),
        () => programScrolls.current?.() === true,
      ),
    [client],
  );
  return {
    access,
    // Includes this person's *other* pages: a speculative wheel moves the
    // same application for every attached viewer, even on the same device.
    solo:
      access.canResize &&
      !!snapshot &&
      !snapshot.participants.some(
        (p) =>
          p.pane_id === paneId &&
          p.participant_id !== participantId &&
          p.activity !== "away" &&
          p.expires_at_unix_ms > collaborationNow(snapshot),
      ) &&
      !snapshot.pane_claims.some(
        (c) =>
          c.pane_id === paneId &&
          c.participant_id !== participantId &&
          c.expires_at_unix_ms > collaborationNow(snapshot),
      ),
    client: guardedClient,
    localScroll,
    programScrolls,
    viewport,
    assertInputAllowed,
    busy,
    error,
    takeOverOnInput,
    takeControl,
  };
}
