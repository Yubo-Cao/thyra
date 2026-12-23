import type {
  DraftTarget,
  Events,
  Pane,
  BridgeHello,
} from "../../shared/protocol/generated";
import type { ConnectionClient } from "./api";
import { thyraSessionStorage } from "./browserStorage";
import type { DraftSync } from "./draftSync";
export const draftPrefix = "promptDraft:";

export const AGENT_DRAFT_PREFIX = "agent:";
const clientId = crypto.getRandomValues(new Uint32Array(4)).join("-");
const copies = new Map<string, DraftSync>();
let routes = new Map<string, DraftTarget>();
const panes = new Map<string, string>();
let connection = "";
let generation = 0;
let owner = "";
let client: ConnectionClient | null = null;
let epoch = 0;

function stableKey(
  target: Pick<DraftTarget, "terminal_id" | "terminal_created_ms">,
) {
  return (
    "draft:" +
    JSON.stringify([
      connection,
      owner,
      target.terminal_id,
      target.terminal_created_ms,
    ])
  );
}

export function draftRouteKey(id: string, pane: string, lease?: number) {
  if (id === connection && (lease === undefined || lease === generation))
    return panes.get(pane);
}

export function draftRouteActive(key: string) {
  return routes.has(key);
}

/** Only the active connection can write. A new lease re-reads opened drafts
 * and retries unsent edits without changing the identity of their contents. */
export function routeComposerDrafts(
  hello: BridgeHello | null,
  lease: ConnectionClient,
  attachEpoch: number,
  editable: readonly Pane[],
  online: boolean,
) {
  const principal = hello?.principal;
  owner =
    principal?.kind === "local"
      ? "local"
      : principal?.kind === "user" && principal.user
        ? "user:" + principal.user.id
        : "";
  connection = lease.connectionId;
  generation = lease.generation;
  const next = new Map<string, DraftTarget>();
  panes.clear();
  if (owner && hello?.capabilities.prompt_drafts) {
    for (const { pane_id, terminal_id, terminal_created_ms } of editable) {
      if (terminal_created_ms === undefined || !terminal_id) continue;
      const target = { pane_id, terminal_id, terminal_created_ms };
      const key = stableKey(target);
      panes.set(pane_id, key);
      next.set(key, { ...target, kind: "terminal" });
      next.set(AGENT_DRAFT_PREFIX + key, { ...target, kind: "agent" });
    }
  }
  const live = online && lease.isCurrent() ? lease : null;
  const changed =
    epoch !== attachEpoch ||
    client?.generation !== live?.generation ||
    client?.connectionId !== live?.connectionId ||
    client?.serverRuntimeGeneration !== live?.serverRuntimeGeneration;
  client = live;
  epoch = attachEpoch;
  const previous = routes;
  routes = next;
  for (const [key, sync] of copies) {
    const target = routes.get(key);
    if (!target) {
      if (previous.has(key)) sync.disconnect();
    } else if (changed || previous.get(key)?.pane_id !== target.pane_id)
      void sync.connect(client, target);
  }
}

export function composerCopy(key: string) {
  return copies.get(key);
}

export function openComposerCopy(
  key: string,
  create: (clientId: string) => DraftSync,
) {
  const target = routes.get(key);
  if (!target) return;
  let sync = copies.get(key);
  if (!sync) {
    sync = create(clientId);
    copies.set(key, sync);
    void sync.connect(client, target);
  }
  return sync;
}

export function receiveComposerDraft(remote: Events["draft.changed"]) {
  const key =
    (remote.kind === "agent" ? AGENT_DRAFT_PREFIX : "") + stableKey(remote);
  if (routes.has(key)) copies.get(key)?.receive(remote);
}

export function composerComposition(key: string, active: boolean) {
  copies.get(key)?.composition(active);
}

export function flushComposerDrafts() {
  for (const sync of copies.values()) void sync.flush(true);
}

export function discardComposerCopy(key: string) {
  copies.get(key)?.discard();
  copies.delete(key);
  thyraSessionStorage.removeItem(draftPrefix + key);
  thyraSessionStorage.removeItem(draftPrefix + "open:" + key);
}

export function signOutDrafts() {
  for (const sync of copies.values()) sync.disconnect();
  copies.clear();
  routes.clear();
  panes.clear();
  for (let i = thyraSessionStorage.length - 1; i >= 0; i--) {
    const key = thyraSessionStorage.key(i);
    if (key?.startsWith(draftPrefix)) thyraSessionStorage.removeItem(key);
  }
}
