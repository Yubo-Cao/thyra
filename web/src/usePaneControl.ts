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
import type { TerminalDisplayParams } from "../../shared/protocol/generated";
import { thyraLocalStorage, thyraSessionStorage } from "./browserStorage";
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
  shouldTakeDisplay,
  assertPaneInputAllowed,
  paneControlClient,
  paneControlState,
} from "./paneControl";
import { store, useStoreSelector } from "./store";

export const DEFAULT_VIEW_KEY = "terminalViewByDefault";

export function usePaneControl(
  client: ConnectionClient,
  paneId: string | undefined,
  container: HTMLElement | null,
  active: boolean,
  online: boolean,
  attachEpoch: number,
) {
  const [snapshot, setSnapshot] = useState<CollaborationSnapshot | null>(null);
  const [mutedInputScope, setMutedInputScope] = useState<string | null>(null);
  const key = `paneMode:${client.connectionId}:${paneId}`;
  const [choice, setChoice] = useState<{ key: string; viewing: boolean }>();
  const viewing = useMemo(() => {
    if (choice?.key === key) return choice.viewing;
    const saved = thyraSessionStorage.getItem(key);
    return saved === null
      ? thyraLocalStorage.getItem(DEFAULT_VIEW_KEY) === "true"
      : saved === "view";
  }, [choice, key]);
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
  const access = paneControlState(
    snapshot,
    paneId,
    participantId,
    mutedInputScope === scope,
    Date.now(),
    {
      viewing,
      readOnly: !!workspace && !workspaceCan(workspace, "edit"),
      overridesProtection: workspaceCan(workspace, "manage"),
      personId:
        identity?.person_id ??
        snapshot?.participants.find((p) => p.participant_id === participantId)
          ?.person_id ??
        null,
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
  const display = useCallback(
    async (action: TerminalDisplayParams["action"], automatic = false) => {
      if (!paneId || !client.isCurrent()) return;
      const params: TerminalDisplayParams = {
        pane_id: paneId,
        action,
        ...(automatic ? { automatic } : {}),
      };
      const result = await client.call("terminal.display", params);
      const owners = parseDisplayOwners(result?.display_owners);
      if (owners && client.isCurrent()) publishDisplayOwners(client, owners);
    },
    [client, paneId],
  );

  const foreground = useCallback(
    () =>
      online &&
      !document.hidden &&
      !!container?.isConnected &&
      container.getClientRects().length > 0,
    [container, online],
  );

  const takeOverOnInput = useCallback(() => {
    if (foreground() && shouldTakeDisplay(accessRef.current))
      void display("take", true).catch(() => {});
  }, [display, foreground]);

  // Do not subscribe ownership changes to activation. Losing a display
  // is never a reason to take it back, nor is a fit or a keyboard resize.
  const opened = useRef<string | null>(null);
  const activePane = useRef(active);
  useEffect(() => {
    if (!paneId || !container || !online || access.readOnly) return;
    let cancelled = false;
    let visible = !document.hidden;
    let activated = false;
    const activate = (action: "join" | "take") => {
      if (
        cancelled ||
        !foreground() ||
        accessRef.current.viewing ||
        !accessRef.current.canSetDisplay
      )
        return;
      activated = true;
      void display(action, true).catch(() => {});
    };
    const reconnect = opened.current === key;
    opened.current = key;
    // Presence registration also supplies the first owner snapshot. Never
    // let a late registration steal the pane after a hide or navigation.
    if (!viewing)
      void updateCollaborationPresence(client, store.get())
        .then(() => {
          if (visible && !activated)
            activate(reconnect || !activePane.current ? "join" : "take");
        })
        .catch(() => {});
    const leave = () => {
      if (!visible) return;
      visible = false;
      if (!accessRef.current.viewing && client.isCurrent())
        void display("release", true).catch(() => {});
    };
    const show = () => {
      if (visible || document.hidden) return;
      visible = true;
      activate(activePane.current ? "take" : "join");
    };
    const visibility = () => (document.hidden ? leave() : show());
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", show);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", show);
    };
  }, [
    client,
    container,
    online,
    paneId,
    key,
    display,
    foreground,
    attachEpoch,
    access.readOnly,
    viewing,
  ]);

  useEffect(() => {
    if (active && !activePane.current) takeOverOnInput();
    activePane.current = active;
  }, [active, takeOverOnInput]);

  // Share the in-flight guard between the buttons and a burst of queued
  // input. Keep the guarded client stable so claim updates never recreate
  // the renderer or detach a live terminal.
  const pending = useRef<string | null>(null);
  const change = useCallback(
    async (action: "claim" | "release" | "take" | "view" | "pin") => {
      const current = () =>
        currentScope.current === scope && client.isCurrent();
      const access = accessRef.current;
      if (!paneId || pending.current === scope || !current() || access.readOnly)
        return;
      const sizing = action === "pin" || action === "take" || action === "view";
      if (
        sizing &&
        action !== "view" &&
        (!access.canSetDisplay || !foreground())
      )
        return;
      if (action === "claim" && access.protectedUntil > Date.now()) return;
      pending.current = scope;
      setBusy(true);
      setError("");
      if (action === "release") {
        // Stop queued input immediately. The device can still size the pane.
        accessRef.current = { ...access, viewOnly: true };
        setMutedInputScope(scope);
      }
      try {
        if (sizing) {
          const save = (viewing: boolean) => {
            thyraSessionStorage.setItem(key, viewing ? "view" : "control");
            setChoice({ key, viewing });
          };
          if (action === "view") {
            accessRef.current = { ...access, viewing: true, canResize: false };
            save(true);
            await display("release");
          } else {
            await display(action);
            if (current()) {
              save(false);
              if (!foreground()) await display("release", true);
            }
          }
          return;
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
          if (claiming) setMutedInputScope(null);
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
    [client, paneId, participantId, scope, display, foreground, key],
  );
  const changeRef = useRef(change);
  changeRef.current = change;
  const guardedClient = useMemo(
    () =>
      paneControlClient(
        client,
        () => accessRef.current,
        () => localScroll.current,
        () => void changeRef.current("claim"),
      ),
    [client],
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
    takeOverOnInput,
    takeControl: () => change("take"),
    watch: () => change("view"),
    toggleDisplayPin: () =>
      change(access.display?.mine && access.display.pinned ? "take" : "pin"),
  };
}
