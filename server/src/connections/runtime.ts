import { hostname } from "node:os";
import type { ServerWebSocket } from "bun";
import { createAgentSessionHandlers } from "../agent/agent-sessions";
import { createAgentSessionFileAccess } from "../agent/session-file-access";
import { createClaimTracker } from "../authz/pane-claims";
import { createTopology, isStructuralEvent } from "../authz/topology";
import type { SafeSend } from "../bridge/client-registry";
import {
  createCollaborationService,
  filterCollaborationEvent,
} from "../bridge/collaboration";
import { createPresenceFocusTracker } from "../bridge/presence-focus";
import { createSettingsRpcHandler } from "../bridge/settings-rpc";
import { readGuiSettings, updateGuiSettings } from "../config/gui-settings";
import { createAppearancePortal } from "../herdr-core/appearance-portal";
import { createDisplayOwnership } from "../herdr-core/display-ownership";
import { followJobWatches, jobWatchDirectory } from "../agent/job-watches";
import { HerdrCoreAdapter } from "../herdr-core/rpc-adapter";
import { createHerdrCoreTerminalBridge } from "../herdr-core/terminal-bridge";
import type { HerdrCoreTarget } from "../herdr-core/types";
import { createHerdrInfoHandler } from "../http/herdr-info";
import { createImageUploadHandler } from "../http/image-upload";
import {
  herdrHostLabel,
  type PresenceContext,
} from "../identity/identity-service";
import {
  createLocalLauncherHost,
  createSshLauncherHost,
} from "../launcher/host";
import {
  agentSessionDefaultArgs,
  createLauncherService,
} from "../launcher/service";
import {
  createTaskEventTracker,
  type TaskEvent,
} from "../notifications/task-events";
import { createShellService } from "../shell/service";
import {
  createRecoveryReporter,
  type Logger,
  silentLogger,
} from "../utils/logger";
import { runProcessWithCodeTimeout, shQuote } from "../utils/process-utils";
import { createFileHandlers } from "../workspace/files";
import { runBinaryProcessWithTimeout } from "../workspace/process";
import { createStatusEnricher } from "../workspace/status";
import { createWorktreeParentStore } from "../worktree/parents";
import {
  createWorktreeRemovalCoordinator,
  createWorktreeRemovalRuntime,
} from "../worktree/remove";
import { sanitizeConnectionError } from "./manager";
import { createEventSubscriptionLoop } from "./subscription-loop";
import { type ConnectionIdentity, LEGACY_DEFAULT_CONNECTION } from "./types";

export const COLLABORATION_FORWARD_INTERVAL_MS = 1000;

/** Deliver the first value at once, then the newest once per interval. */
export function createTrailingThrottle<T>(
  intervalMs: number,
  deliver: (value: T) => void,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: { value: T } | null = null;
  const open = () => {
    timer = setTimeout(() => {
      timer = null;
      if (!pending) return;
      const { value } = pending;
      pending = null;
      deliver(value);
      open();
    }, intervalMs);
  };
  return {
    push(value: T) {
      if (timer) {
        pending = { value };
        return;
      }
      deliver(value);
      open();
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      pending = null;
    },
  };
}

export interface ConnectionRuntimeConfig {
  target: HerdrCoreTarget;
  sshHost?: string;
  machine?: string;
}

type MarkRpcError = (
  ws: ServerWebSocket<unknown>,
  id: string | null | undefined,
  detail?: string,
) => void;

export function createLegacyConnectionRuntime(args: {
  identity?: ConnectionIdentity;
  connectionGeneration?: number;
  config: ConnectionRuntimeConfig;
  logger?: Logger;
  safeSend: SafeSend;
  clientLabel: (ws: ServerWebSocket<unknown>) => string;
  markRpcError: MarkRpcError;
  presentSnapshot?: <T>(snapshot: T, context: PresenceContext) => T;
  agentHostCommand?: () => string | null;
  socketIdentity?: (ws: ServerWebSocket<unknown>) => {
    participantId: string;
    deviceKey: string;
  } | null;
  onEvent: (event: unknown, identity: ConnectionIdentity) => void;
  onTaskEvent?: (event: TaskEvent) => void;
  onTaskInvalidated?: (paneId: string) => void;
  onError?: (error: unknown, identity: ConnectionIdentity) => void;
  onTransportExit?: (error: Error) => void;
}) {
  const identity = { ...(args.identity ?? LEGACY_DEFAULT_CONNECTION) };
  const connectionGeneration = args.connectionGeneration ?? 0;
  const logger = args.logger ?? silentLogger;
  const { config } = args;
  const sshHost = () => config.sshHost;
  const presenceContext: PresenceContext = {
    tuiDevice: herdrHostLabel(config.sshHost, hostname()),
  };

  const appearancePortal =
    !config.sshHost && !config.machine
      ? createAppearancePortal({ logger: logger.child("portal") })
      : undefined;

  const herdr = new HerdrCoreAdapter({
    target: config.target,
    machine: config.machine,
    appearancePortal,
  });
  // Watches are registered on the host of the agent, so only for its own core.
  const watches = jobWatchDirectory();
  const stopJobWatches =
    watches && config.target.kind === "socket" && !config.machine
      ? followJobWatches({
          directory: watches,
          socketPath: config.target.socketPath,
          onChange: (waits) => herdr.setWaits(waits),
        })
      : null;

  const shell = createShellService({
    call: (method, params) => herdr.call(method, params, 2000),
    enabled: !config.sshHost && !config.machine,
  });

  const presenceFocus = createPresenceFocusTracker();
  // Which device sizes each pane; announced at once like focus changes.
  const graceMs = Number(process.env.THYRA_DISPLAY_GRACE_MS);
  const displayOwnership = createDisplayOwnership({
    graceMs:
      Number.isSafeInteger(graceMs) && graceMs >= 0 && graceMs <= 2_147_483_647
        ? graceMs
        : undefined,
    onChange: (owners) => {
      if (disposed) return;
      args.onEvent(
        {
          event: "collaboration.display",
          data: { display_owners: owners },
        },
        identity,
      );
    },
    // One controller: when it loses the display to a viewer elsewhere (or
    // gives it up), its input claim ends too.
    onVacate: (pane_id, participant_id) => {
      if (disposed) return;
      const params = { pane_id, participant_id };
      void collaboration
        .call("collaboration.release", params)
        .then((result) =>
          claims.observeResult("collaboration.release", params, result),
        )
        .catch(() => undefined);
    },
  });
  const presence = {
    ...presenceFocus,
    annotate<T>(snapshot: T): T {
      return displayOwnership.annotate(presenceFocus.annotate(snapshot));
    },
  };
  const presentSnapshot = <T>(snapshot: T): T => {
    const filtered = presence.annotate(snapshot);
    return args.presentSnapshot
      ? args.presentSnapshot(filtered, presenceContext)
      : filtered;
  };

  const collaborationForward = createTrailingThrottle(
    COLLABORATION_FORWARD_INTERVAL_MS,
    (event: unknown) =>
      args.onEvent(filterCollaborationEvent(event, presentSnapshot), identity),
  );

  const claims = createClaimTracker();
  const topology = createTopology({
    listPanes: () => herdr.call("pane.list", {}, 5000),
  });

  // `herdr-core` does not own Thyra's multi-viewer presence leases; Thyra's
  // bridge-local collaboration service manages them directly.
  const collaboration = createCollaborationService({
    presence,
    onFocus: (focus) =>
      args.onEvent(
        {
          event: "collaboration.focus",
          data: { type: "collaboration_focus", focus },
        },
        identity,
      ),
    onSnapshot: (snapshot) => {
      claims.observeSnapshot(snapshot);
      collaborationForward.push({
        event: "collaboration.updated",
        data: { type: "collaboration_updated", snapshot },
      });
    },
  });

  const agentSessionFiles = createAgentSessionFileAccess({
    sshHost: config.sshHost,
    runBinaryProcessWithTimeout,
    shQuote,
  });
  const agentSessions = createAgentSessionHandlers({
    herdrCall: (method: string, params?: Record<string, unknown>) =>
      herdr.call(method, params),
    files: agentSessionFiles,
  });
  const worktreeParents = createWorktreeParentStore({
    connectionId: identity.id,
    herdr,
    sshHost,
  });
  const { handleHerdrInfo } = createHerdrInfoHandler({
    ping: () => herdr.ping(),
  });
  const files = createFileHandlers({
    herdr,
    sshHost,
    runProcessWithCodeTimeout,
    shQuote,
  });
  const status = createStatusEnricher({
    connectionId: identity.id,
    sshHost,
    runProcessWithCodeTimeout,
    shQuote,
  });
  const worktreeRemovalCoordinator = createWorktreeRemovalCoordinator();
  const worktreeRemovalRuntime = createWorktreeRemovalRuntime({
    host: sshHost(),
    runProcessWithCodeTimeout,
    shQuote,
  });
  const handleImageUpload = createImageUploadHandler({ sshHost });
  const launcher = createLauncherService({
    connectionId: identity.id,
    host: config.sshHost
      ? createSshLauncherHost({
          host: config.sshHost,
          runProcessWithCodeTimeout,
          shQuote,
        })
      : createLocalLauncherHost(runProcessWithCodeTimeout),
    herdrCall: (method, params, timeoutMs) =>
      herdr.call(method, params, timeoutMs),
    readSettings: readGuiSettings,
    updateSettings: updateGuiSettings,
    agentHostCommand: args.agentHostCommand,
    agentSessionArgs: agentSessionDefaultArgs,
  });

  const handleSettingsRpc = createSettingsRpcHandler({
    connectionId: identity.id,
    connectionGeneration,
    onTerminalTransportSettingsChanged: (enabled) => {
      if (disposed) return;
      args.onEvent(
        {
          event: "settings.terminal_transport.updated",
          data: { surface_codecs: enabled },
        },
        identity,
      );
    },
    safeSend: args.safeSend,
    markRpcError: args.markRpcError,
  });

  const closedWorkspaces = new Map<string, number>();
  function firstWorkspaceClose(id: string) {
    const now = Date.now();
    for (const [key, at] of closedWorkspaces) {
      if (now - at >= 5000) closedWorkspaces.delete(key);
    }
    if (closedWorkspaces.has(id)) return false;
    closedWorkspaces.set(id, now);
    return true;
  }

  const terminalBridge = createHerdrCoreTerminalBridge({
    connectionId: identity.id,
    connectionGeneration,
    client: herdr.client,
    remote: !!(config.sshHost || config.machine),
    resolveTerminalId: (id) => herdr.resolveTerminalId(id),
    lookupPaneId: async (terminalId) => {
      const list = (await herdr.call("pane.list", {}, 5000)) as {
        panes?: Array<{ pane_id?: string; terminal_id?: string }>;
      };
      return (
        list.panes?.find((p) => p.terminal_id === terminalId)?.pane_id ?? null
      );
    },
    logger: logger.child("terminal"),
    safeSend: args.safeSend,
    clientLabel: args.clientLabel,
    markRpcError: args.markRpcError,
    onForgetPane: (id) => shell.state.forget(id),
    onPaneInput: (pane) => {
      if (!config.sshHost && !config.machine) shell.state.dirty(pane);
    },
    onPaneAlternateScreen: (pane, active) =>
      shell.state.setAlternate(pane, active),
    displayOwnership,
    appearancePortal,
    socketIdentity: args.socketIdentity,
    onWorkspaceGone: (workspace_id) => {
      if (!firstWorkspaceClose(workspace_id)) return;
      const event = { event: "workspace.closed", data: { workspace_id } };
      taskEvents.handleHerdrEvent(event);
      topology.invalidate();
      args.onEvent(event, identity);
    },
  });

  herdr.setDirectInput(terminalBridge.writeInput);
  herdr.setTerminalInputSerializer(terminalBridge.serializeTerminalInput);
  herdr.setStitchGuard({
    begin: terminalBridge.beginStitch,
    end: terminalBridge.endStitch,
    mark: terminalBridge.markStitchUnresolved,
    clear: terminalBridge.clearStitchUnresolved,
    wait: terminalBridge.waitForStitchClear,
  });

  const pendingTaskEvents = new Map<string, TaskEvent>();
  const taskEvents = createTaskEventTracker(
    async (event) => {
      if (!args.onTaskEvent || disposed) return;
      pendingTaskEvents.set(event.paneId, event);
      const [workspaceResult, tabResult] = await Promise.all([
        herdr
          .call("workspace.get", { workspace_id: event.workspaceId }, 5000)
          .catch(() => null),
        herdr
          .call("tab.list", { workspace_id: event.workspaceId }, 5000)
          .catch(() => null),
      ]);
      if (disposed || pendingTaskEvents.get(event.paneId) !== event) return;
      pendingTaskEvents.delete(event.paneId);
      const workspaceLabel = workspaceResult?.workspace?.label;
      const tab = Array.isArray(tabResult?.tabs)
        ? tabResult.tabs.find(
            (item: { tab_id?: unknown; workspace_id?: unknown } | null) =>
              item?.tab_id === event.tabId &&
              item?.workspace_id === event.workspaceId,
          )
        : undefined;
      args.onTaskEvent({
        ...event,
        workspaceLabel:
          typeof workspaceLabel === "string" ? workspaceLabel : undefined,
        tabLabel: typeof tab?.label === "string" ? tab.label : undefined,
      });
    },
    (paneId) => {
      pendingTaskEvents.delete(paneId);
      args.onTaskInvalidated?.(paneId);
    },
  );

  const onHerdrEvent = (event: unknown) => {
    taskEvents.handleHerdrEvent(event);
    const name = (event as { event?: string })?.event;
    const kind = typeof name === "string" ? name.replace("_", ".") : "";
    if (name === "pane.agent_status_changed") {
      const { data } = event as {
        data: { pane_id: string; agent?: string; agent_status?: string };
      };
      terminalBridge.agentChanged(data.pane_id, data.agent, data.agent_status);
    }
    if (
      kind === "pane.exited" ||
      kind === "pane.closed" ||
      kind === "tab.closed" ||
      kind === "workspace.closed" ||
      kind === "workspace.created"
    ) {
      const data = (
        event as { data?: { pane_id?: unknown; workspace_id?: unknown } }
      ).data;
      const pane = typeof data?.pane_id === "string" ? data.pane_id : undefined;
      const workspace =
        typeof data?.workspace_id === "string" ? data.workspace_id : undefined;
      if (kind === "workspace.created") {
        if (workspace) closedWorkspaces.delete(workspace);
      } else {
        if (
          kind === "workspace.closed" &&
          workspace &&
          !firstWorkspaceClose(workspace)
        ) {
          return;
        }
        terminalBridge.paneRemoved(pane, kind, workspace);
      }
    }
    if (isStructuralEvent(name)) topology.invalidate();
    args.onEvent(event, identity);
  };

  const onHerdrError = (error: unknown) => args.onError?.(error, identity);
  const onTransportDisconnect = (error: Error) => {
    if (disposed) return;
    if (config.sshHost && args.onTransportExit) {
      args.onTransportExit(error);
    }
  };
  herdr.on("event", onHerdrEvent);
  herdr.on("error", onHerdrError);
  herdr.client.on("disconnected", onTransportDisconnect);

  const eventSubscriptionRecovery = createRecoveryReporter({
    logger: logger.child("events"),
    failureMessage: "event subscription failed",
    recoveryMessage: "event subscription recovered",
  });

  const subscriptionLoop = createEventSubscriptionLoop({
    subscribe: () => {
      let handle: { close: () => void } | null = null;
      let cancelled = false;
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      const onSubClosed = () => {
        herdr.off("subscription-closed", onSubClosed);
        resolveClosed();
      };
      herdr.on("subscription-closed", onSubClosed);
      const ready = herdr
        .subscribe()
        .then((next) => {
          if (cancelled) {
            next.close();
            return;
          }
          handle = next;
        })
        .catch((error) => {
          herdr.off("subscription-closed", onSubClosed);
          resolveClosed();
          throw error;
        });
      return {
        ready,
        closed,
        close: () => {
          cancelled = true;
          herdr.off("subscription-closed", onSubClosed);
          handle?.close();
          handle = null;
          resolveClosed();
        },
      };
    },
    onReady: () => {
      // Seed task-event state once connected so initial agents don't alert.
      const rev = taskEvents.beginPaneList();
      void herdr
        .call("pane.list", {}, 5000)
        .then((res) => taskEvents.reconcilePaneList(res, rev))
        .catch(() => undefined);
      args.onEvent({ event: "session.resync_required", data: {} }, identity);
      if (!eventSubscriptionRecovery.recovered({ connection: identity.id })) {
        logger.info("subscribed to herdr-core events", {
          connection: identity.id,
        });
        return;
      }
      topology.invalidate();
    },
    onSubscribeError: (error) =>
      eventSubscriptionRecovery.failure(sanitizeConnectionError(error), {
        connection: identity.id,
        retry_ms: 2_000,
      }),
    onSubscriptionClosed: () =>
      eventSubscriptionRecovery.failure("subscription closed", {
        connection: identity.id,
        retry_ms: 2_000,
      }),
  });

  let transportStarted = false;
  let backgroundStarted = false;
  let disposed = false;
  let stopTask: Promise<void> | null = null;

  async function startTransport() {
    if (disposed) throw new Error("connection runtime is disposed");
    if (transportStarted) return;
    await herdr.ping(8_000);
    if (!disposed) transportStarted = true;
  }

  function startBackground() {
    if (disposed) throw new Error("connection runtime is disposed");
    if (backgroundStarted) return;
    backgroundStarted = true;
    void shell
      .start()
      .catch(() => logger.warn("shell state tracking unavailable"));
    subscriptionLoop.start();
  }

  function stop() {
    if (stopTask) return stopTask;
    if (disposed) return Promise.resolve();
    disposed = true;
    collaborationForward.cancel();
    backgroundStarted = false;
    herdr.off("event", onHerdrEvent);
    herdr.off("error", onHerdrError);
    herdr.client.off("disconnected", onTransportDisconnect);
    taskEvents.stop();
    pendingTaskEvents.clear();
    terminalBridge.dispose();
    appearancePortal?.dispose();
    displayOwnership.clear();
    const subscriptionStop = subscriptionLoop.stop();
    stopJobWatches?.();
    herdr.close();
    stopTask = Promise.all([shell.stop(), subscriptionStop]).then(
      () => undefined,
    );
    return stopTask;
  }

  const socketPath =
    config.target.kind === "socket" ? config.target.socketPath : "";

  return {
    identity,
    presenceContext,
    socketPath,
    sshHost,
    herdr,
    shell,
    collaboration,
    claims,
    displayOwnership,
    topology,
    worktreeParents,
    handleHerdrInfo,
    handleImageUpload,
    handleSettingsRpc,
    launcher,
    files,
    status,
    worktreeRemovalCoordinator,
    worktreeRemovalRuntime,
    terminalBridge,
    agentSessions,
    startTransport,
    startBackground,
    stop,
  };
}

export type LegacyConnectionRuntime = ReturnType<
  typeof createLegacyConnectionRuntime
>;
