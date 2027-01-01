import type {
  RemoteMicControl,
  TerminalRemoteMicResult,
} from "../../../shared/protocol/generated";
import { authorize } from "../authz/authorize";
import { collaborationParams } from "../authz/collaboration-params";
import {
  annotateOwnerAccess,
  filterDisplayOwners,
  filterListResult,
  filterPresenceResult,
  narrowLayoutResult,
  withoutGroup,
} from "../authz/filters";
import type { ConnectionRpcContext, RpcHandler } from "./context";
import { PANE_INPUT_METHODS } from "./methods";

/** `shell.*`: shell integration state of a pane. */
async function shell(ctx: ConnectionRpcContext) {
  const { ws, id, method, params, principal, connectionId } = ctx;
  const { requestIsCurrent, encode, sendReply, sendError, connection } = ctx;
  const { clients, socketPrincipals, participantIds, authzDeps, safeSend } =
    ctx.services;
  try {
    const result = await connection.shell.rpc(
      method,
      params ?? {},
      ws,
      (state) => {
        // Claims and grants can change after subscribing; never reuse the
        // subscription's authorization for later private shell state.
        void authorize(
          {
            principal: socketPrincipals.get(ws) ?? principal,
            method: "shell.subscribe",
            params: { pane_id: state.pane_id },
            connectionId,
            participantId: participantIds.get(ws) ?? null,
          },
          authzDeps,
        )
          .then((decision) => {
            if (!decision.allowed || !clients.has(ws) || !requestIsCurrent())
              return;
            safeSend(
              ws,
              encode({
                event: "shell.state",
                data: connection.shell.state.current(state.pane_id) ?? state,
              }),
              "shell-state",
            );
          })
          .catch(() => {});
      },
      requestIsCurrent,
      // A socket that closed meanwhile must not be subscribed again.
      () => clients.has(ws),
    );
    sendReply({ id, result }, method);
  } catch (error) {
    sendError("shell-rpc-error", error);
  }
}

/** `terminal.*`: the terminal bridge answers on the socket itself. */
function terminal(ctx: ConnectionRpcContext) {
  const { ws, id, method, params, requestIsCurrent, roles, scope, terminalOp } =
    ctx;
  if (!ctx.services.clients.has(ws)) return;
  const { terminalBridge } = ctx.connection;
  return terminalBridge.handleTerminalRpc(
    ws,
    id,
    method,
    params ?? {},
    requestIsCurrent,
    roles ? (result) => filterDisplayOwners(result, roles, scope) : undefined,
    ctx.authorization.canSizeTerminal,
    params.prepare_mic === true &&
      ctx.services.localConnections.has(ctx.connectionId ?? "")
      ? () => ctx.services.remoteMic.retain()
      : undefined,
    ctx.authorization.canControlScroll,
    terminalOp,
  );
}

/** `collaboration.*`: presence and single-writer pane control. */
/** Ends another page's protected claim, for a caller allowed to override it. */
export async function releaseProtectedClaim(
  connection: Pick<
    ConnectionRpcContext["connection"],
    "claims" | "collaboration"
  >,
  paneId: string,
  participantId: string,
) {
  const holder = connection.claims.get(paneId);
  if (
    !holder ||
    holder.participantId === participantId ||
    (holder.protectedUntil ?? 0) <= Date.now()
  )
    return;
  const params = { participant_id: holder.participantId, pane_id: paneId };
  connection.claims.observeResult(
    "collaboration.release",
    params,
    await connection.collaboration.call("collaboration.release", params),
  );
}

async function collaborate(ctx: ConnectionRpcContext) {
  const { ws, id, method, params, principal, authorization } = ctx;
  const { sendReply, sendError, roles, scope, connection } = ctx;
  const { clients, participantIds, socketPresence, clientIdentity } =
    ctx.services;
  const { collaboration } = connection;
  try {
    // The bridge, not the page, decides the participant id, role, name
    // and color; a page can only act as its own participant.
    const participantId = participantIds.get(ws);
    if (!participantId) throw new Error("presence unavailable");
    const validParams = collaborationParams(
      method,
      params ?? {},
      participantId,
      principal.kind === "guest"
        ? {
            workspace: principal.link.workspaceId,
            pane: principal.link.paneId,
          }
        : null,
    );
    const callParams =
      method === "collaboration.update"
        ? await clientIdentity.presenceParams(ws, validParams)
        : validParams;
    if (
      method === "collaboration.claim" &&
      authorization.takeoverAnytime &&
      callParams.takeover === true
    ) {
      // Workspace owners and admins, and the holder's other windows, take
      // control during the protection.
      await releaseProtectedClaim(
        connection,
        String(callParams.pane_id),
        participantId,
      );
    }
    let raw: unknown;
    if (method === "collaboration.leave") {
      // Presence comes off the socket first, so a page closing meanwhile
      // does not leave a second time. A failed call puts it back: the
      // participant is still present upstream, and a retry or the socket's
      // close must still be able to leave for it.
      const held = socketPresence.get(ws);
      socketPresence.delete(ws);
      try {
        raw = await collaboration.call(method, callParams);
      } catch (error) {
        if (held && clients.has(ws) && !socketPresence.has(ws))
          socketPresence.set(ws, held);
        throw error;
      }
      // An update that raced the call made the participant present again.
      if (!socketPresence.has(ws))
        clientIdentity.forgetParticipant(participantId);
    } else {
      if (method === "collaboration.update") {
        // A page that closed meanwhile has already left; do not revive it.
        if (!clients.has(ws)) return;
        socketPresence.set(ws, collaboration);
      }
      raw = await collaboration.call(method, callParams);
    }
    connection.claims.observeResult(method, callParams, raw);
    const result = clientIdentity.annotateResult(
      raw,
      connection.presenceContext,
    );
    sendReply(
      {
        id,
        result: roles ? filterPresenceResult(result, roles, scope) : result,
      },
      method,
    );
  } catch (e) {
    sendError(`${method}-error`, e);
  }
}

/** `settings.*`: the settings service answers on the socket itself. */
function settings(ctx: ConnectionRpcContext) {
  const { ws, id, method, params, requestIsCurrent } = ctx;
  const { handleSettingsRpc } = ctx.connection;
  return handleSettingsRpc(ws, id, method, params ?? {}, requestIsCurrent);
}

/** `launcher.*`: starting agents and shells. */
async function launcher(ctx: ConnectionRpcContext) {
  const { ws, id, method, params, requestIsCurrent, sendReply, sendError } =
    ctx;
  const { clients } = ctx.services;
  const { connection } = ctx;
  const { terminalBridge } = connection;
  try {
    const result = await connection.launcher.call(
      method,
      params ?? {},
      requestIsCurrent,
    );
    const paneId = (result as { pane_id?: unknown }).pane_id;
    if (typeof paneId === "string" && clients.has(ws))
      terminalBridge.notePaneInput(ws, paneId);
    sendReply({ id, result }, method);
  } catch (e) {
    sendError(`${method}-error`, e);
  }
}

/**
 * Every other allowed method goes to `herdr-core` via the adapter; list
 * results are filtered to what the caller may see.
 */
/** Terminal ids of the current panes; an unreadable pane list advertises none. */
async function liveTerminalIds(
  herdr: ConnectionRpcContext["connection"]["herdr"],
): Promise<string[]> {
  const result = (await herdr.call("pane.list", {}).catch(() => null)) as {
    panes?: { terminal_id?: unknown }[];
  } | null;
  return (result?.panes ?? []).flatMap((pane) =>
    typeof pane.terminal_id === "string" && pane.terminal_id
      ? [pane.terminal_id]
      : [],
  );
}

const PANE_CREATE_METHODS = new Set([
  "workspace.create",
  "tab.create",
  "pane.split",
]);

async function tabSiblingsForPane(
  herdr: ConnectionRpcContext["connection"]["herdr"],
  paneId: string,
): Promise<string[]> {
  const result = (await herdr.call("pane.list", {}).catch(() => null)) as {
    panes?: Array<{ pane_id?: unknown; tab_id?: unknown; focused?: unknown }>;
  } | null;
  const panes = result?.panes ?? [];
  const target = panes.find((p) => p.pane_id === paneId);
  if (!target || typeof target.tab_id !== "string" || !target.tab_id) return [];
  return panes
    .filter(
      (p) =>
        p.tab_id === target.tab_id &&
        typeof p.pane_id === "string" &&
        p.pane_id &&
        p.pane_id !== paneId,
    )
    .sort((a, b) => Number(b.focused === true) - Number(a.focused === true))
    .map((p) => p.pane_id as string);
}

export async function passThroughToHerdr(ctx: ConnectionRpcContext) {
  const { ws, id, method, params, authorization, roles, scope } = ctx;
  const { sendReply, sendError } = ctx;
  const { clients } = ctx.services;
  const { herdr, worktreeParents, terminalBridge } = ctx.connection;
  const { enrichWorkspacesWithGitStatus } = ctx.connection.status;
  if (
    PANE_INPUT_METHODS.has(method) &&
    typeof params?.pane_id === "string" &&
    params.pane_id &&
    // The socket may have closed during authorization; do not re-register it.
    clients.has(ws)
  )
    terminalBridge.notePaneInput(ws, params.pane_id);
  const closingPaneId =
    method === "pane.close" && typeof params?.pane_id === "string"
      ? params.pane_id
      : null;
  const closingOwner = closingPaneId
    ? terminalBridge.snapshotPaneOwner(closingPaneId)
    : null;
  const closingSiblings =
    closingPaneId && closingOwner
      ? await tabSiblingsForPane(herdr, closingPaneId)
      : [];
  try {
    const rawResult = await herdr.call(
      method,
      params ?? {},
      undefined,
      terminalBridge.displayFor(ws),
    );
    if (closingOwner && closingSiblings.length > 0) {
      for (const siblingId of closingSiblings) {
        terminalBridge.inheritPaneOwner(siblingId, closingOwner);
      }
    }
    if (PANE_CREATE_METHODS.has(method) && clients.has(ws)) {
      const createdPaneId =
        (rawResult as { pane?: { pane_id?: unknown } })?.pane?.pane_id ??
        (rawResult as { root_pane?: { pane_id?: unknown } })?.root_pane
          ?.pane_id;
      if (typeof createdPaneId === "string" && createdPaneId) {
        terminalBridge.claimCreatedPane(ws, createdPaneId);
      }
    }
    let result = rawResult;
    if (method === "workspace.list") {
      result = await worktreeParents.enrichWorkspaceList(result);
      result = await enrichWorkspacesWithGitStatus(result);
      result = {
        ...result,
        endpoint_availability: terminalBridge.endpointAvailability(
          await liveTerminalIds(herdr),
        ),
      };
    }
    if (authorization.entry.scope === "list")
      result = roles
        ? filterListResult(result, roles, scope)
        : method === "workspace.list"
          ? annotateOwnerAccess(result)
          : result;
    else if (roles && method === "workspace.rename" && result?.workspace)
      result = { ...result, workspace: withoutGroup(result.workspace) };
    else if (scope && method === "pane.layout")
      result = narrowLayoutResult(result, scope);
    sendReply({ id, result }, method);
  } catch (e) {
    sendError(`${method}-error`, e);
  }
}

/** Authorize on every press, including on already connected RTC channels. */
async function remoteMicChannel(ctx: ConnectionRpcContext) {
  const { ws, params, id, requestIsCurrent, sendError, sendReply } = ctx;
  const { remoteMic, localConnections, micChannels, clients, safeSend } =
    ctx.services;
  const dictate = params.mode === "dictate";
  const local = () => dictate || localConnections.has(ctx.connectionId ?? "");
  if (!local())
    return sendError(
      ctx.method,
      new Error("this pane does not run on the Thyra host"),
    );
  const status = await remoteMic.status();
  if (!status.available || (dictate && !status.dictation))
    return sendError(
      ctx.method,
      new Error(status.reason ?? "host microphone unavailable"),
    );
  if (!clients.has(ws)) return;
  if (!requestIsCurrent())
    return sendError(ctx.method, new Error("connection changed"));
  const channel = micChannels.grant(ws, (channel) => {
    const notify = (event: Omit<RemoteMicControl, "channel" | "type">) =>
      safeSend(
        ws,
        JSON.stringify({
          control: {
            type: "remote_mic",
            channel,
            ...event,
          } satisfies RemoteMicControl,
        }),
        "remote-mic",
      );
    if (!requestIsCurrent() || !local()) {
      notify({ code: 4101, reason: "connection changed" });
      return null;
    }
    return remoteMic.open(
      {
        send: (message) => notify({ message }),
        close: (code, reason) => {
          micChannels.ended(ws, channel);
          notify({ code, reason });
        },
      },
      { dictate },
    );
  });
  if (
    sendReply(
      { id, result: { channel } satisfies TerminalRemoteMicResult },
      ctx.method,
    ) &&
    params.start === true
  )
    micChannels.start(ws, channel);
}

/** Terminals, panes and presence of one connection's session. */
export const sessionRpcMethods: Record<
  string,
  RpcHandler<ConnectionRpcContext>
> = {
  "terminal.remote_mic": remoteMicChannel,
};

export const sessionRpcPrefixes: readonly (readonly [
  string,
  RpcHandler<ConnectionRpcContext>,
])[] = [
  ["shell.", shell],
  ["terminal.", terminal],
  ["collaboration.", collaborate],
  ["settings.", settings],
  ["launcher.", launcher],
];
