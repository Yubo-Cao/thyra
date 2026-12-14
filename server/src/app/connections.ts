import { rmSync } from "node:fs";
import { thyraHostCommand } from "../agent-session/host-command";
import { filterEvent } from "../authz/filters";
import { createCompactEvents } from "../bridge/compact-events";
import type { SocketData } from "../bridge/socket-data";
import type { ClientRegistry } from "../bridge/client-registry";
import { HerdrClient } from "../bridge/herdr-client";
import type { SshTunnelConfig } from "../bridge/ssh-tunnel";
import { summarizeHerdrEvent } from "../connections/log-detail";
import {
  ConnectionManager,
  type ConnectionRuntimeContext,
  sanitizeConnectionError,
} from "../connections/manager";
import {
  ConnectionProfileService,
  connectionIdentityForProfile,
  loadConnectionProfileBootstrap,
  type SyntheticLocalProfile,
  testConnectionSockets,
} from "../connections/profile-service";
import {
  type ConnectionProfile,
  ConnectionProfileStore,
} from "../connections/profiles";
import {
  createLegacyRoutingLogger,
  serializeHerdrEventEnvelope,
} from "../connections/protocol";
import {
  createLegacyConnectionRuntime,
  type LegacyConnectionRuntime,
} from "../connections/runtime";
import { createSshProfileRuntimeConfig } from "../connections/ssh-profile-runtime";
import { LEGACY_DEFAULT_CONNECTION_ID } from "../connections/types";
import {
  createHerdrSetupHandlers,
  herdrSetupGuardForProfile,
} from "../http/herdr-setup";
import { createRecoveryReporter, type RecoveryReporter } from "../utils/logger";
import type { AccountServices } from "./accounts";
import type { ServerBootstrap } from "./bootstrap";
import type { LiveSessions } from "./live-sessions";

/** Native and inferred closures revoke the same access, once per grant or link. */
export function revokeClosedWorkspace(
  event: unknown,
  connectionId: string,
  accounts: Pick<AccountServices["accountStore"], "removeWorkspaceGrants">,
  links: Pick<AccountServices["shareLinks"], "revokeWorkspaceLinks">,
  invalidate: () => void,
) {
  const envelope = event as {
    event?: unknown;
    data?: { workspace_id?: unknown };
  } | null;
  if (
    envelope?.event !== "workspace.closed" &&
    envelope?.event !== "workspace_closed"
  )
    return;
  const id = envelope.data?.workspace_id;
  if (typeof id !== "string" || !id) return;
  const removed = accounts.removeWorkspaceGrants(connectionId, id);
  const revoked = links.revokeWorkspaceLinks(connectionId, id);
  if (removed.length || revoked) invalidate();
}

export type ConnectionWiring = ReturnType<typeof createConnectionWiring>;

/**
 * The connection registry: the profiles loaded from disk, the manager that
 * runs them and the runtime each profile starts, wired to the browser
 * sockets its events go to.
 */
export function createConnectionWiring(deps: {
  bootstrap: ServerBootstrap;
  registry: ClientRegistry;
  accounts: AccountServices;
  sessions: LiveSessions;
}) {
  const { config, logger, downstreamConnectionConfig } = deps.bootstrap;
  const {
    clients,
    socketPrincipals,
    participantIds,
    safeSend,
    clientLabel,
    markRpcError,
  } = deps.registry;
  const { clientIdentity, accessControl, accountStore, shareLinks } =
    deps.accounts;
  const { checkLiveSessions, viewerRoles, peekScope } = deps.sessions;
  const legacyRoutingLogger = createLegacyRoutingLogger({
    log: (message) =>
      logger.warn("deprecated request routing", { detail: message }),
  });

  const connectionProfileStore = new ConnectionProfileStore();
  const syntheticLegacyProfile: SyntheticLocalProfile = {
    id: LEGACY_DEFAULT_CONNECTION_ID,
    label: "Default",
    type: "local",
    control_socket_path: config.socketPath,
    client_socket_path: config.clientSocketPath,
    auto_connect: true,
  };
  const explicitLegacyOverride = Boolean(
    config.hasExplicitSocketPath ||
      config.hasExplicitClientSocketPath ||
      config.sshHost ||
      config.session,
  );
  let connectionBootstrap;
  try {
    connectionBootstrap = loadConnectionProfileBootstrap({
      store: connectionProfileStore,
      legacyProfile: syntheticLegacyProfile,
      explicitLegacyOverride,
    });
  } catch (error) {
    const registryLoadError = sanitizeConnectionError(error);
    logger.error("invalid connection registry preserved", {
      error: registryLoadError,
      profile_mutations: "disabled",
    });
    connectionBootstrap = {
      defaultConnectionId: LEGACY_DEFAULT_CONNECTION_ID,
      explicitLegacyOverride,
      persistedRegistry: null,
      registryLoadError,
      registrations: [
        { profile: syntheticLegacyProfile, readOnly: true as const },
      ],
    };
  }

  const connectionFailureReporters = new Map<string, RecoveryReporter>();
  const readyConnectionGenerations = new Map<string, number>();

  function connectionFailureReporter(connectionId: string): RecoveryReporter {
    let reporter = connectionFailureReporters.get(connectionId);
    if (!reporter) {
      reporter = createRecoveryReporter({
        logger: logger.child("connections"),
        failureMessage: "connection degraded",
        recoveryMessage: "connection recovered",
      });
      connectionFailureReporters.set(connectionId, reporter);
    }
    return reporter;
  }

  const connectionManager = new ConnectionManager<LegacyConnectionRuntime>(
    connectionBootstrap.defaultConnectionId,
    (status) => {
      const fields = {
        connection: status.id,
        state: status.state,
        generation: status.generation,
      };
      logger.debug("connection status", {
        ...fields,
        error: status.error?.message,
      });
      const reporter = connectionFailureReporter(status.id);
      if (
        (status.state === "error" || status.state === "reconnecting") &&
        status.error
      ) {
        reporter.failure(status.error.message, fields);
        return;
      }
      if (status.state !== "ready") return;
      if (reporter.recovered(fields)) {
        readyConnectionGenerations.set(status.id, status.generation);
      } else if (
        readyConnectionGenerations.get(status.id) !== status.generation
      ) {
        readyConnectionGenerations.set(status.id, status.generation);
        logger.info("connection ready", fields);
      }
    },
    logger.child("connections"),
  );

  const { handleHerdrStatus, handleHerdrSetup } = createHerdrSetupHandlers({
    ping: () => {
      const runtime = connectionManager.defaultReadyRuntime();
      return runtime
        ? runtime.herdr.ping()
        : new HerdrClient(config.socketPath).ping();
    },
    guard: () =>
      herdrSetupGuardForProfile(
        config,
        connectionProfiles
          .list()
          .find((profile) => profile.id === connectionManager.defaultId()),
      ),
  });

  /** Connections whose Herdr runs on this host (no SSH), by id. */
  const localConnections = new Set<string>();

  function runtimeFactoryForProfile(
    profile: ConnectionProfile | SyntheticLocalProfile,
  ) {
    const identity = connectionIdentityForProfile(profile);
    return (context: ConnectionRuntimeContext) => {
      const profileConfig: SshTunnelConfig =
        profile.id === LEGACY_DEFAULT_CONNECTION_ID
          ? downstreamConnectionConfig
          : profile.type === "ssh"
            ? createSshProfileRuntimeConfig(profile)
            : {
                socketPath: profile.control_socket_path,
                clientSocketPath: profile.client_socket_path,
                sshHost: undefined,
                session: undefined,
                hasExplicitSocketPath: true,
                hasExplicitClientSocketPath: true,
                ownedRuntimeDirectory: undefined,
              };
      if (profileConfig.sshHost) localConnections.delete(identity.id);
      else localConnections.add(identity.id);
      const compact = new WeakMap<
        object,
        ReturnType<typeof createCompactEvents>
      >();
      let runtime: LegacyConnectionRuntime;
      try {
        runtime = createLegacyConnectionRuntime({
          identity,
          connectionGeneration: context.generation,
          config: profileConfig,
          logger: logger.child("connection"),
          safeSend,
          clientLabel,
          markRpcError,
          presentSnapshot: clientIdentity.annotateSnapshot,
          // Agent sessions are served for the default connection's panes
          // when its Herdr runs on this host (see app/agent-sessions.ts).
          agentHostCommand: () =>
            !profileConfig.sshHost &&
            connectionManager.defaultId() === identity.id
              ? thyraHostCommand()
              : null,
          socketIdentity: (ws) => {
            const participantId = participantIds.get(ws);
            return participantId
              ? {
                  participantId,
                  deviceKey: clientIdentity.deviceKeyOf(ws) ?? clientLabel(ws),
                }
              : null;
          },
          onTaskInvalidated: (paneId) =>
            deps.accounts.notifications.invalidate(identity.id, paneId),
          onTaskEvent: (event) => {
            const connections = connectionProfiles.list();
            void deps.accounts.notifications
              .task(
                {
                  ...event,
                  connectionId: identity.id,
                  connectionLabel:
                    connections.length > 1
                      ? (connections.find(
                          (connection) => connection.id === identity.id,
                        )?.label ?? identity.label)
                      : undefined,
                  runtimeGeneration: context.generation,
                },
                runtime.herdr,
                context.isCurrent,
              )
              .catch(() => logger.warn("Unable to dispatch task notification"));
          },
          onEvent: (event, eventIdentity) => {
            if (!context.isCurrent()) return;
            if (logger.enabled("debug"))
              logger.debug("Herdr event", {
                connection: eventIdentity.id,
                detail: summarizeHerdrEvent(event),
              });
            revokeClosedWorkspace(
              event,
              eventIdentity.id,
              accountStore,
              shareLinks,
              () => {
                accessControl.invalidate();
                checkLiveSessions();
              },
            );
            try {
              const line = serializeHerdrEventEnvelope(
                eventIdentity.id,
                event,
                context.generation,
              );
              // Each viewer sees only its workspaces' events.
              const views = new Map<string, string | null>();
              for (const ws of clients) {
                const deliver = (cache: Map<string, string | null>) => {
                  if (!context.isCurrent() || !clients.has(ws)) return;
                  const roles = viewerRoles(ws, eventIdentity.id);
                  if (!roles) {
                    safeSend(ws, line, "event");
                    return;
                  }
                  const key = socketPrincipals.get(ws)?.key ?? "";
                  let view = cache.get(key);
                  if (view === undefined) {
                    const filtered = filterEvent(
                      event,
                      roles,
                      peekScope(ws, eventIdentity.id),
                    );
                    view = !filtered
                      ? null
                      : serializeHerdrEventEnvelope(
                          eventIdentity.id,
                          "resync" in filtered
                            ? { event: "session.resync_required", data: {} }
                            : filtered.event,
                          context.generation,
                        );
                    cache.set(key, view);
                  }
                  if (view) safeSend(ws, view, "event");
                };
                if ((ws.data as SocketData).compactEvents) {
                  let push = compact.get(ws);
                  if (!push) {
                    push = createCompactEvents();
                    compact.set(ws, push);
                  }
                  // Membership may change during the delay. Filter again at
                  // delivery time without reusing another socket's view.
                  push(event, () => {
                    try {
                      deliver(new Map());
                    } catch (error) {
                      logger.warn("dropped invalid Herdr event", {
                        connection: eventIdentity.id,
                        error: sanitizeConnectionError(error),
                      });
                    }
                  });
                } else deliver(views);
              }
            } catch (error) {
              logger.warn("dropped invalid Herdr event", {
                connection: eventIdentity.id,
                error: sanitizeConnectionError(error),
              });
            }
          },
          onTransportExit: profileConfig.sshHost
            ? (error) => {
                if (!context.isCurrent()) return;
                const reconnecting = connectionProfiles.willRetry(
                  profile.id,
                  error,
                );
                context.reportError(error, { reconnecting });
                connectionProfiles.runtimeFailed(profile.id, error);
              }
            : undefined,
        });
      } catch (error) {
        if (profileConfig.ownedRuntimeDirectory) {
          rmSync(profileConfig.ownedRuntimeDirectory, {
            recursive: true,
            force: true,
          });
        }
        throw error;
      }
      return {
        ...runtime,
        async startTransport() {
          await runtime.startTransport();
          await testConnectionSockets(
            profileConfig.socketPath,
            profileConfig.clientSocketPath,
          );
        },
      };
    };
  }

  const connectionProfiles = new ConnectionProfileService({
    manager: connectionManager,
    store: connectionProfileStore,
    bootstrap: connectionBootstrap,
    createRuntime: runtimeFactoryForProfile,
  });

  return {
    connectionManager,
    connectionProfiles,
    localConnections,
    legacyRoutingLogger,
    handleHerdrStatus,
    handleHerdrSetup,
  };
}
