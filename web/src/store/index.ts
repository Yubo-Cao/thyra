// The application store: composes the slices in this directory into the one
// `store` object the UI uses, and wires them to the bridge on `init`.
//
// Layering (each module imports only from those above it):
//   preferences -> core -> notifications -> refresh -> actions -> updates
//   -> connection -> navigation -> workspaces, worktrees, git
import {
  flushComposerDrafts,
  routeComposerDrafts,
} from "../composerPersistence";
import { activateTerminalComposerDraftScope } from "../terminalComposer";
import { refreshAgentBrowserStatus } from "../agentBrowser";
import { setAgentSessionsAvailable } from "../agentSessions";
import { reloadWatchedPanes } from "../paneWatch";
import { bridge, type ConnectionSummary } from "../api";
import { navigationScope, rememberBrowserPane } from "../browserNavigation";
import { prepareAppUpdate, servesOtherBuild } from "../appServiceWorker";
import { hostCapable } from "../capabilities";
import { t } from "../i18n";
import { onProthyraResume } from "../prothyra";
import { afterStartup } from "../startupGate";
import {
  applyConnectionCatalog,
  connectionActions,
  handleHello,
  handleSocketSwap,
  handleStatus,
  markInitialized,
  markTerminalReattachPending,
  rearmTerminalAttachmentsAfterCatalog,
  refreshBridgeStatus,
  refreshOnReturn,
  resetConnectionRuntime,
  startPollingUnlessPaused,
} from "./connection";
import {
  captureConnectionLease,
  getState,
  type Notice,
  set,
  state,
  subscribe,
} from "./core";
import { gitActions } from "./git";
import { navigationActions } from "./navigation";
import {
  handleBrowserReviewEvent,
  notificationActions,
  reloadTaskNotificationPreferences,
  restoreTaskNotifications,
} from "./notifications";
import { taskNotificationStorageChanged } from "./preferences";
import { handleHerdrEvent, refreshNow } from "./refresh";
import {
  redirectToLogin,
  reloadWhenUpdatedServerIsReady,
  startUpdatePolling,
  updateActions,
  updatePollingActive,
} from "./updates";
import { workspaceActions } from "./workspaces";
import { worktreeActions } from "./worktrees";

export {
  isTaskNotificationTarget,
  TASK_NOTIFICATION_ACTIVATE_EVENT,
  type TaskNotificationTarget,
} from "../taskNotifications";
export {
  noticeAutoDismissDelay,
  useStoreSelector,
  type Notice,
  type State,
  type UpdateInfo,
} from "./core";
export {
  endpointCreationReason,
  terminalNavigationLoading,
  useEndpointCreationReason,
} from "./navigation";
export {
  taskNotificationTargetFromNotice,
  taskNotificationTargetIsCurrent,
} from "./notifications";
export {
  WORKTREE_REMOVED_EVENT,
  type WorktreeRemovedTarget,
} from "./worktrees";

/** The newer frontend build the page last offered a reload for. */
let offeredWebEntry: string | undefined;

function init() {
  if (!markInitialized()) return;
  // Keep the last authenticated scope while the socket is offline.
  let draftHello = bridge.hello;
  const routeDrafts = () => {
    const lease = captureConnectionLease();
    const writable = new Set(
      state.workspaces
        .filter((workspace) => workspace.capabilities?.includes("edit"))
        .map((workspace) => workspace.workspace_id),
    );
    routeComposerDrafts(
      draftHello,
      lease.client,
      state.terminalAttachEpoch,
      state.panes.filter((pane) => writable.has(pane.workspace_id)),
      state.status === "connected" && !state.connectionPaused,
    );
    activateTerminalComposerDraftScope(lease.connectionId, lease.generation);
  };
  subscribe((next, prev) => {
    if (
      next.panes !== prev.panes ||
      next.workspaces !== prev.workspaces ||
      next.activeConnectionId !== prev.activeConnectionId ||
      next.status !== prev.status ||
      next.connectionGeneration !== prev.connectionGeneration ||
      next.connections !== prev.connections ||
      next.terminalAttachEpoch !== prev.terminalAttachEpoch ||
      next.connectionPaused !== prev.connectionPaused
    )
      routeDrafts();
  });
  window.addEventListener("pagehide", flushComposerDrafts);
  document.addEventListener("visibilitychange", flushComposerDrafts);
  subscribe((next, previous) => {
    if (
      next.selectedPaneId === previous.selectedPaneId &&
      next.panes === previous.panes &&
      next.activeConnectionId === previous.activeConnectionId
    )
      return;
    const pane = next.panes.find((p) => p.pane_id === next.selectedPaneId);
    rememberBrowserPane(
      navigationScope(
        next.activeConnectionId,
        next.serverRuntimeGeneration,
        bridge.hello?.principal,
      ),
      pane,
    );
  });
  // Background-notification sync (service worker, push subscription) is
  // not needed for the first terminal output.
  afterStartup(() => void restoreTaskNotifications());
  window.addEventListener("storage", (event) => {
    if (taskNotificationStorageChanged(event))
      reloadTaskNotificationPreferences();
    reloadWatchedPanes(event);
  });
  bridge.onHello((hello) => {
    draftHello = hello;
    handleHello(hello.default_connection_id);
    routeDrafts();
    set({
      host: hostCapable(hello.principal),
      nesting: hello.capabilities?.workspace_parent === true,
    });
    setAgentSessionsAvailable(hello.capabilities.agent_sessions === true);
    void refreshAgentBrowserStatus(state.host !== false);
    // A deploy restarted the bridge under this open page: offer a reload
    // (an in-app update reloads by itself).
    if (
      import.meta.env.PROD &&
      hello.web_entry !== offeredWebEntry &&
      !state.webUpdateAvailable &&
      !state.pendingRestartVersion &&
      servesOtherBuild(hello.web_entry)
    ) {
      offeredWebEntry = hello.web_entry;
      set({ webUpdateAvailable: true });
      prepareAppUpdate();
    }
  });
  bridge.onStatus(handleStatus);
  bridge.onSocketSwap(handleSocketSwap);
  const showTransport = () =>
    set({
      bridgeTransport:
        bridge.transport === "p2p"
          ? "p2p"
          : bridge.hello?.rtc
            ? "websocket"
            : null,
    });
  bridge.onTransport(showTransport);
  bridge.onHello(showTransport);
  bridge.onEvent(handleHerdrEvent);
  bridge.onEvent(handleBrowserReviewEvent);
  bridge.onControl((control) => {
    if (control.type === "pause_connection") {
      store.pauseConnection(
        control.reason ??
          t(
            "Another Thyra client paused this connection. Resume when you want this browser to sync again.",
          ),
      );
    }
  });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshOnReturn();
    });
  }
  if (typeof window !== "undefined") {
    window.addEventListener("focus", refreshOnReturn);
    window.addEventListener("online", refreshOnReturn);
    onProthyraResume(refreshOnReturn);
  }
  // Open the socket right away: on slow HTTP/1.1 links it would otherwise
  // queue behind the terminal chunks for one of six connections.
  if (!state.connectionPaused) bridge.connect();
  // If the server requires a password and the session is missing/expired,
  // bounce to the login page instead of spinning on a failing socket.
  fetch("/api/health", {
    credentials: "same-origin",
    cache: "no-store",
  }).then(
    (r) => {
      if (r.status === 401) {
        bridge.disconnect();
        redirectToLogin();
        return;
      }
      if (state.pendingRestartVersion) {
        void reloadWhenUpdatedServerIsReady(state.pendingRestartVersion);
      }
      startPollingUnlessPaused();
    },
    () => {
      // Offline (the worker's cached shell): the socket keeps reconnecting.
    },
  );
}

export const store = {
  get: getState,
  subscribe,
  init,
  refresh: refreshNow,
  ...connectionActions,
  ...navigationActions,
  ...workspaceActions,
  ...worktreeActions,
  ...gitActions,
  ...notificationActions,
  ...updateActions,

  clearNotice() {
    set({ notice: null });
  },

  notify(notice: Notice) {
    set({ notice });
  },

  dismissWebUpdate() {
    set({ webUpdateAvailable: false });
  },
};

/** Test-only singleton seam for deterministic deferred production-store tests. */
export const __storeTesting = {
  handleHerdrEvent,
  startUpdatePolling,
  updatePollingActive,
  refreshBridgeStatus,
  markTerminalReattachPending,
  rearmTerminalAttachmentsAfterCatalog,
  replaceState: resetConnectionRuntime,
  applyCatalog(connections: ConnectionSummary[], defaultConnectionId: string) {
    applyConnectionCatalog({
      connections,
      default_connection_id: defaultConnectionId,
    });
  },
};
