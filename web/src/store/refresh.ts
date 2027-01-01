import { receiveComposerDraft } from "../composerPersistence";
import type { Events } from "../../../shared/protocol/generated";
import { clearTerminalComposerDrafts } from "../terminalComposer";
import { bridge, type ProtocolClient } from "../api";
// Metadata refresh: pull workspaces, tabs, panes and the active layout for the
// active connection, publish only what changed, and resolve in-flight focus.
import type { HerdrEventMsg } from "../api";
import { withAgentActivity } from "../agentOrder";
import {
  navigationScope,
  projectBrowserLayout,
  projectBrowserNavigation,
  restoreBrowserPane,
} from "../browserNavigation";
import { parseEndpointAvailability } from "../endpointAvailability";
import { forgetTabLayoutsExcept, rememberTabLayout } from "../tabLayout";
import type { PaneLayout, Tab, Workspace } from "../types";
import {
  captureConnectionLease,
  connectionEventIsActive,
  jsonDeepEqual,
  leaseIsCurrent,
  set,
  setForConnection,
  type State,
  state,
} from "./core";
import { notifyCompletedTasks, taskCompletionTracker } from "./notifications";

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
const refreshingConnectionKeys = new Set<string>();
const queuedConnectionKeys = new Set<string>();
// Event-driven refreshes already keep metadata current; the backstop poll
// skips a tick that follows one, so an active session does not pay for both.
export let lastRefreshStartedAt = 0;

function pickActiveTabId(s: State): string | undefined {
  const focusedWs = s.workspaces.find((w) => w.focused);
  if (focusedWs?.active_tab_id) return focusedWs.active_tab_id;
  const focusedTab = s.tabs.find((t) => t.focused);
  return focusedTab?.tab_id ?? s.tabs[0]?.tab_id;
}

const REFRESH_SLICE_KEYS = [
  "workspaces",
  "tabs",
  "panes",
  "layout",
  "browserNavigation",
  "endpointAvailability",
] as const;
const REFRESH_SCALAR_KEYS = ["error", "selectedPaneId"] as const;

/**
 * Reuse the previous reference for every refresh slice whose content is
 * unchanged so memoized consumers stay valid, and return null when nothing
 * changed at all so the caller can skip broadcasting a no-op state. Scalars
 * are only adopted when their value actually moved.
 */
export function stabilizeRefreshPatch(
  snapshot: State,
  next: Partial<State>,
): Partial<State> | null {
  const patch: Partial<State> = {};
  let changed = false;
  const adoptSlice = <K extends (typeof REFRESH_SLICE_KEYS)[number]>(
    key: K,
  ) => {
    if (!(key in next)) return;
    const incoming = next[key] as State[K];
    const current = snapshot[key];
    if (incoming === current || jsonDeepEqual(incoming, current)) {
      patch[key] = current;
    } else {
      patch[key] = incoming;
      changed = true;
    }
  };
  for (const key of REFRESH_SLICE_KEYS) adoptSlice(key);
  const adoptScalar = <K extends (typeof REFRESH_SCALAR_KEYS)[number]>(
    key: K,
  ) => {
    if (!(key in next)) return;
    if (next[key] === snapshot[key]) return;
    patch[key] = next[key] as State[K];
    changed = true;
  };
  for (const key of REFRESH_SCALAR_KEYS) adoptScalar(key);
  if (!changed) return null;
  patch.lastRefresh = next.lastRefresh ?? Date.now();
  return patch;
}

// --- Refresh ---

export async function refreshNow(
  lease = captureConnectionLease(),
  retryingLayout = false,
) {
  if (
    state.connectionPaused ||
    state.status !== "connected" ||
    !leaseIsCurrent(lease)
  ) {
    return;
  }
  const refreshKey = `${lease.connectionId}:${lease.generation}`;
  if (refreshingConnectionKeys.has(refreshKey)) {
    queuedConnectionKeys.add(refreshKey);
    return;
  }
  refreshingConnectionKeys.add(refreshKey);
  let retryLayout = false;
  lastRefreshStartedAt = Date.now();
  const navigationAtEntry = state.browserNavigation;
  const endpointAvailabilityAtEntry = state.endpointAvailability;
  try {
    const client: ProtocolClient = lease.client;
    const [wsRes, tabRes, paneRes, agentRes] = await Promise.all([
      client.call("workspace.list"),
      client.call("tab.list"),
      client.call("pane.list"),
      // Older servers may omit agent metadata; ordinary navigation still works.
      client.call("agent.list").catch(() => null),
    ]);
    if (!leaseIsCurrent(lease)) return;
    const workspaces: Workspace[] = wsRes?.workspaces ?? [];
    const tabs: Tab[] = tabRes?.tabs ?? [];
    const panes = withAgentActivity(paneRes?.panes ?? [], agentRes);
    const liveTabIds = new Set(tabs.map((tab) => tab.tab_id));
    forgetTabLayoutsExcept(lease.connectionId, lease.generation, liveTabIds);
    const completedPanes = taskCompletionTracker.update(
      lease.connectionId,
      panes,
    );

    const next: Partial<State> = {
      endpointAvailability: parseEndpointAvailability(
        wsRes?.endpoint_availability,
      ),
      workspaces,
      tabs,
      panes,
      error: null,
      lastRefresh: Date.now(),
    };
    Object.assign(
      next,
      projectBrowserNavigation(
        restoreBrowserPane(
          state.browserNavigation,
          navigationScope(
            lease.connectionId,
            lease.client.serverRuntimeGeneration,
            bridge.hello?.principal,
          ),
          panes,
        ),
        workspaces,
        tabs,
        panes,
      ),
    );
    // Fetch layout for the active tab (needs a pane_id in that tab).
    const merged = { ...state, ...next } as State;
    const activeTabId = pickActiveTabId(merged);
    const aPane =
      panes.find((p) => p.tab_id === activeTabId && p.focused) ??
      panes.find((p) => p.tab_id === activeTabId);
    if (aPane) {
      try {
        const lr = await client.call("pane.layout", {
          pane_id: aPane.pane_id,
        });
        if (!leaseIsCurrent(lease)) return;
        const observedLayout = (lr?.layout ?? null) as PaneLayout | null;
        // Panes can move or close between pane.list and pane.layout. Never
        // substitute shared layout focus for a missing browser-selected pane.
        const staleLayout =
          observedLayout &&
          (observedLayout.tab_id !== activeTabId ||
            observedLayout.workspace_id !== aPane.workspace_id ||
            (next.selectedPaneId &&
              !observedLayout.panes.some(
                (pane) => pane.pane_id === next.selectedPaneId,
              )));
        const layout = staleLayout ? null : observedLayout;
        if (staleLayout) queuedConnectionKeys.add(refreshKey);
        rememberTabLayout(lease.connectionId, lease.generation, layout);
        next.layout = projectBrowserLayout(layout, next.selectedPaneId ?? null);
      } catch (error) {
        // A close can land between pane.list and pane.layout. Discard this
        // snapshot and re-read once instead of publishing a dead selection.
        if (
          error instanceof Error &&
          /^pane_not_found\b/.test(error.message) &&
          !retryingLayout
        ) {
          queuedConnectionKeys.add(refreshKey);
          retryLayout = true;
          return;
        }
        next.layout = null;
        next.error = error instanceof Error ? error.message : String(error);
      }
    } else {
      next.layout = null;
    }

    // Never publish a layout fetched for an older browser navigation target.
    if (navigationAtEntry !== state.browserNavigation) {
      queuedConnectionKeys.add(refreshKey);
      return;
    }

    // Close/reattach can replace advertisements while either RPC is pending.
    // Keep that newer slice without discarding useful topology/layout updates.
    if (endpointAvailabilityAtEntry !== state.endpointAvailability) {
      delete next.endpointAvailability;
      queuedConnectionKeys.add(refreshKey);
    }
    const patch = stabilizeRefreshPatch(state, next);
    if (patch) {
      if (!setForConnection(lease, patch)) return;
    } else if (!leaseIsCurrent(lease)) {
      return;
    }
    notifyCompletedTasks(lease, completedPanes, workspaces, tabs);
  } catch (error) {
    if (navigationAtEntry === state.browserNavigation)
      setForConnection(lease, { error: (error as Error).message });
    else queuedConnectionKeys.add(refreshKey);
  } finally {
    refreshingConnectionKeys.delete(refreshKey);
    if (queuedConnectionKeys.delete(refreshKey) && leaseIsCurrent(lease)) {
      void refreshNow(lease, retryLayout);
    }
  }
}

export function scheduleRefresh(lease = captureConnectionLease()) {
  if (state.connectionPaused || !leaseIsCurrent(lease)) return;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (leaseIsCurrent(lease)) void refreshNow(lease);
  }, 80);
}

export function cancelScheduledRefresh() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

/** Forget queued follow-up refreshes (and, for tests, in-flight ones). */
export function clearRefreshQueue(includeInFlight = false) {
  queuedConnectionKeys.clear();
  if (includeInFlight) refreshingConnectionKeys.clear();
}

function patchPaneInPlace(
  paneId: string,
  patch: (pane: State["panes"][number]) => State["panes"][number] | null,
) {
  const index = state.panes.findIndex((p) => p.pane_id === paneId);
  if (index < 0) return;
  const current = state.panes[index];
  const next = patch(current);
  if (!next || next === current) return;
  const panes = state.panes.slice();
  panes[index] = next;
  set({ panes });
}

export function handleHerdrEvent(event: HerdrEventMsg) {
  if (
    !state.connectionPaused &&
    connectionEventIsActive(
      state,
      event.connection_id,
      event.connection_generation,
    )
  ) {
    if (event.event === "draft.changed") {
      receiveComposerDraft(event.data as Events["draft.changed"]);
      return;
    }
    if (
      (event.event === "pane.closed" || event.event === "pane.exited") &&
      typeof event.data?.pane_id === "string"
    ) {
      clearTerminalComposerDrafts(
        state.activeConnectionId,
        state.connectionGeneration,
        [event.data.pane_id],
      );
      if (event.event === "pane.exited") {
        patchPaneInPlace(event.data.pane_id, (pane) => {
          if (!pane.agent && !pane.display_agent) return null;
          const next = { ...pane };
          delete next.agent;
          delete next.display_agent;
          return next;
        });
      }
    }
    if (
      event.event === "pane.agent_detected" &&
      typeof event.data?.pane_id === "string"
    ) {
      const released = event.data.released === true;
      const nextAgent =
        !released && typeof event.data.agent === "string" && event.data.agent
          ? event.data.agent
          : undefined;
      const nextStatus =
        typeof event.data.final_status === "string"
          ? event.data.final_status
          : typeof event.data.agent_status === "string"
            ? event.data.agent_status
            : undefined;
      patchPaneInPlace(event.data.pane_id, (pane) => {
        if (released) {
          if (
            !pane.agent &&
            !pane.display_agent &&
            (!nextStatus || pane.agent_status === nextStatus)
          )
            return null;
          const next = { ...pane };
          delete next.agent;
          delete next.display_agent;
          if (nextStatus) next.agent_status = nextStatus;
          return next;
        }
        if (
          pane.agent === nextAgent &&
          pane.display_agent === nextAgent &&
          (!nextStatus || pane.agent_status === nextStatus)
        )
          return null;
        return {
          ...pane,
          ...(nextAgent ? { agent: nextAgent, display_agent: nextAgent } : {}),
          ...(nextStatus ? { agent_status: nextStatus } : {}),
        };
      });
    }
    if (
      event.event === "pane.agent_status_changed" &&
      typeof event.data?.pane_id === "string"
    ) {
      const nextStatus =
        typeof event.data.agent_status === "string"
          ? event.data.agent_status
          : undefined;
      const nextAgent =
        typeof event.data.agent === "string" && event.data.agent
          ? event.data.agent
          : undefined;
      const nextDisplay =
        typeof event.data.display_agent === "string" && event.data.display_agent
          ? event.data.display_agent
          : nextAgent;
      patchPaneInPlace(event.data.pane_id, (pane) => {
        const statusChanged =
          nextStatus !== undefined && pane.agent_status !== nextStatus;
        const agentChanged =
          nextAgent !== undefined && pane.agent !== nextAgent;
        const displayChanged =
          nextDisplay !== undefined && pane.display_agent !== nextDisplay;
        if (!statusChanged && !agentChanged && !displayChanged) return null;
        return {
          ...pane,
          ...(nextStatus !== undefined ? { agent_status: nextStatus } : {}),
          ...(nextAgent !== undefined ? { agent: nextAgent } : {}),
          ...(nextDisplay !== undefined ? { display_agent: nextDisplay } : {}),
        };
      });
    }
    // Presence snapshots carry their own state (see collaboration.ts) and
    // arrive while anyone types; they never change workspace metadata.
    // Agent session events stream a transcript and carry their own state.
    if (
      event.event === "collaboration.updated" ||
      event.event === "collaboration_updated" ||
      event.event === "collaboration.focus" ||
      event.event.startsWith("agent_session.")
    )
      return;
    scheduleRefresh();
  }
}
