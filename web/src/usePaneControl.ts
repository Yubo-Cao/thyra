import { t } from "./i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConnectionClient } from "./api";
import {
  collaborationNow,
  collaborationProfile,
  collaborationSelfIdentity,
  parseDisplayOwners,
  parseSnapshot,
  publishCollaborationSnapshot,
  publishDisplayOwners,
  subscribeCollaborationSnapshot,
  updateCollaborationPresence,
  type CollaborationSnapshot,
} from "./collaboration";
import { workspaceCan } from "./capabilities";
import {
  assertPaneInputAllowed,
  paneControlClient,
  paneControlState,
} from "./paneControl";
import { store, useStoreSelector } from "./store";

export function usePaneControl(
  client: ConnectionClient,
  paneId: string | undefined,
) {
  const [snapshot, setSnapshot] = useState<CollaborationSnapshot | null>(null);
  const [viewingScope, setViewingScope] = useState<string | null>(null);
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
  const access = paneControlState(
    snapshot,
    paneId,
    participantId,
    viewingScope === scope,
    Date.now(),
    {
      readOnly: !!workspace && !workspaceCan(workspace, "edit"),
      overridesProtection: workspaceCan(workspace, "manage"),
      personId: collaborationSelfIdentity()?.person_id ?? null,
    },
  );
  const accessRef = useRef(access);
  accessRef.current = access;
  // Set by the terminal view: opens local history for a read-only viewer.
  const localScroll = useRef<
    ((params: Record<string, unknown>) => void) | null
  >(null);
  const assertInputAllowed = useCallback(() => {
    assertPaneInputAllowed(accessRef.current);
  }, []);
  // Share the in-flight guard between the buttons and a burst of queued
  // input. Keep the guarded client stable so claim updates never recreate
  // the renderer or detach a live terminal.
  const pending = useRef<string | null>(null);
  const change = useCallback(
    async (action: "claim" | "release" | "display") => {
      const current = () =>
        currentScope.current === scope && client.isCurrent();
      const access = accessRef.current;
      if (!paneId || pending.current === scope || !current() || access.readOnly)
        return;
      if (action === "display" && !access.canSetDisplay) return;
      if (action === "claim" && access.protectedUntil > Date.now()) return;
      pending.current = scope;
      setBusy(true);
      setError("");
      if (action === "release") {
        // Stop queued input immediately. The device can still size the pane.
        accessRef.current = { ...access, viewOnly: true };
        setViewingScope(scope);
      }
      try {
        if (action === "display") {
          const result = await client.call("terminal.display", {
            pane_id: paneId,
            action:
              access.display?.mine && access.display.pinned ? "release" : "pin",
          });
          if (!current()) return;
          const owners = parseDisplayOwners(result?.display_owners);
          if (owners && publishDisplayOwners(client, owners)) return;
        } else {
          await updateCollaborationPresence(client, store.get());
          if (!current()) return;
          const claiming = action === "claim";
          const result = await client.call(
            claiming ? "collaboration.claim" : "collaboration.release",
            {
              pane_id: paneId,
              participant_id: participantId,
              ...(claiming ? { takeover: true, protect_ms: 15_000 } : {}),
            },
          );
          if (!current()) return;
          if (claiming && result?.granted !== true)
            throw new Error(
              t(
                "Another collaborator controls this pane. Try again when its protection ends.",
              ),
            );
          if (claiming) setViewingScope(null);
        }
        const latest = parseSnapshot(await client.call("collaboration.list"));
        if (current() && latest) publishCollaborationSnapshot(client, latest);
      } catch (failure) {
        if (current())
          setError(
            failure instanceof Error ? failure.message : String(failure),
          );
      } finally {
        if (pending.current === scope) {
          pending.current = null;
          if (currentScope.current === scope) setBusy(false);
        }
      }
    },
    [client, paneId, participantId, scope],
  );
  const guardedClient = useMemo(
    () =>
      paneControlClient(
        client,
        () => accessRef.current,
        () => localScroll.current,
        () => void change("claim"),
      ),
    [client, change],
  );
  return {
    access,
    client: guardedClient,
    localScroll,
    assertInputAllowed,
    busy,
    error,
    toggleInput: () =>
      change(access.ownsInput && !access.viewOnly ? "release" : "claim"),
    toggleDisplay: () => change("display"),
  };
}
