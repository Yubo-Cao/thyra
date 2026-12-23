import type {
  DraftSetParams,
  DraftTarget,
  Events,
  Pane,
} from "../../../shared/protocol/generated";
import { canUsePaneDirectory } from "../authz/authorize";
import type { ConnectionRpcContext } from "./context";

export async function handleDraft(ctx: ConnectionRpcContext) {
  const { principal, services, connectionId, params, ws, id } = ctx;
  const { pane_id, terminal_id, terminal_created_ms, kind } = params;
  const fail = () =>
    ctx.sendError("draft", new Error("Draft unavailable for this pane"));
  if (
    !connectionId ||
    principal.kind === "guest" ||
    typeof pane_id !== "string" ||
    !pane_id ||
    typeof terminal_id !== "string" ||
    !terminal_id ||
    !Number.isSafeInteger(terminal_created_ms) ||
    (kind !== "terminal" && kind !== "agent")
  )
    return fail();
  const target: DraftTarget = {
    pane_id,
    terminal_id,
    terminal_created_ms,
    kind,
  };
  try {
    // Resolve the actual pane even for admins and workspace-prefixed ids.
    const { pane }: { pane: Pane } = await ctx.connection.herdr.call(
      "pane.get",
      { pane_id },
    );
    if (
      !ctx.requestIsCurrent() ||
      !services.clients.has(ws) ||
      pane.pane_id !== pane_id ||
      pane.terminal_id !== terminal_id ||
      pane.terminal_created_ms !== terminal_created_ms ||
      !canUsePaneDirectory(
        services.authzDeps,
        principal,
        connectionId,
        pane.workspace_id,
        pane_id,
      )
    )
      return fail();
    const store = services.drafts;
    if (ctx.method === "draft.get") {
      ctx.sendReply(
        { id, result: store.read(principal.key, connectionId, target) },
        "draft",
      );
      return;
    }
    const { client_id, text, images } = params as DraftSetParams;
    if (typeof client_id !== "string" || !client_id || client_id.length > 128)
      return fail();
    const result = store.write(principal.key, connectionId, target, {
      text,
      images,
    });
    ctx.sendReply({ id, result }, "draft");
    const data: Events["draft.changed"] = { ...result, client_id };
    const event = ctx.encode({ event: "draft.changed", data });
    for (const peer of services.clients) {
      const other = services.socketPrincipals.get(peer);
      if (
        peer !== ws &&
        other &&
        other.kind !== "guest" &&
        other.key === principal.key &&
        canUsePaneDirectory(
          services.authzDeps,
          other,
          connectionId,
          pane.workspace_id,
          pane_id,
        )
      )
        services.safeSend(peer, event, "draft");
    }
  } catch {
    // Never surface request contents via an exception or the RPC log.
    fail();
  }
}
