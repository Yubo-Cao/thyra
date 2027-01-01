import type {
  LayoutPane,
  LayoutSplit,
  Pane,
  PaneWait,
  PaneLayout,
  Rect,
  Tab,
  Workspace,
} from "../../../shared/protocol/generated";
import type {
  HcTerminal,
  HerdrAppDocument,
  HerdrAppNode,
  HerdrAppSpace,
  HerdrAppTab,
} from "./types";
import {
  outermostWorkspace,
  STANDALONE_SPACE_ID,
  workspaceGroupPath,
  workspaceParents,
} from "../../../shared/workspaceGroup";

export { STANDALONE_SPACE_ID };

export const STANDALONE_TAB_ID = "hc-terminals:t1";

const DEFAULT_LAYOUT_AREA: Rect = { x: 0, y: 0, width: 120, height: 40 };

/** Qualify an address with a remote `hc` machine prefix, matching `herdr-app/src/mirror.rs`. */
export function qualifyAddress(id: string, machine?: string | null): string {
  if (!machine) return id;
  return id.startsWith(`${machine}/`) ? id : `${machine}/${id}`;
}

/** Strip a remote `hc` machine prefix when reading/writing that machine's doc. */
export function localAddress(id: string, machine?: string | null): string {
  if (!machine) return id;
  const prefix = `${machine}/`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

export function normalizeHerdrAppDocument(raw: unknown): HerdrAppDocument {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { spaces: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawSpaces = Array.isArray(obj.spaces) ? obj.spaces : [];
  const spaces: HerdrAppSpace[] = [];
  for (const item of rawSpaces) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const spaceObj = item as Record<string, unknown>;
    const id =
      typeof spaceObj.id === "string" && spaceObj.id ? spaceObj.id : "";
    if (!id) continue;
    const rawTabs = Array.isArray(spaceObj.tabs) ? spaceObj.tabs : [];
    const tabs: HerdrAppTab[] = [];
    for (const tabItem of rawTabs) {
      if (!tabItem || typeof tabItem !== "object" || Array.isArray(tabItem)) {
        continue;
      }
      const tabObj = tabItem as Record<string, unknown>;
      const tabId = typeof tabObj.id === "string" && tabObj.id ? tabObj.id : "";
      if (!tabId) continue;
      const root = normalizeNode(tabObj.root);
      tabs.push({
        ...tabObj,
        id: tabId,
        name: typeof tabObj.name === "string" ? tabObj.name : tabId,
        root,
      });
    }
    spaces.push({
      ...spaceObj,
      id,
      name: typeof spaceObj.name === "string" ? spaceObj.name : id,
      folder: typeof spaceObj.folder === "string" ? spaceObj.folder : "",
      tabs,
    });
  }
  return { ...obj, spaces };
}

function normalizeNode(raw: unknown): HerdrAppNode {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { id: "", type: "row", children: [] };
  }
  const node = raw as Record<string, unknown>;
  const id = typeof node.id === "string" ? node.id : "";
  const type = node.type;
  if (type === "block") {
    const content =
      node.content &&
      typeof node.content === "object" &&
      !Array.isArray(node.content)
        ? (node.content as Record<string, unknown>)
        : {};
    return { ...node, id, type: "block", content };
  }
  if (type === "row" || type === "column" || type === "stack") {
    const children = Array.isArray(node.children)
      ? node.children.map(normalizeNode)
      : [];
    return { ...node, id, type, children } as HerdrAppNode;
  }
  return { id, type: "row", children: [] };
}

export function blockTerminalId(node: HerdrAppNode): string | null {
  if (node.type !== "block") return null;
  const terminal = (node.content as { terminal?: unknown }).terminal;
  return typeof terminal === "string" && terminal.length > 0 ? terminal : null;
}

export interface NodeTerminalRef {
  paneId: string;
  terminalId: string;
  node: HerdrAppNode;
}

/** Collect every terminal block in depth-first left-to-right order. */
export function collectTerminalBlocks(node: HerdrAppNode): NodeTerminalRef[] {
  const out: NodeTerminalRef[] = [];
  const walk = (current: HerdrAppNode) => {
    const terminalId = blockTerminalId(current);
    if (terminalId) {
      out.push({
        paneId: current.id || terminalId,
        terminalId,
        node: current,
      });
      return;
    }
    if (
      current.type === "row" ||
      current.type === "column" ||
      current.type === "stack"
    ) {
      for (const child of current.children) walk(child);
    }
  };
  walk(node);
  return out;
}

function childWeight(node: HerdrAppNode): number {
  if (node.size && "weight" in node.size && Number.isFinite(node.size.weight)) {
    return Math.max(0.05, node.size.weight);
  }
  return 1;
}

function normalizedWeights(children: HerdrAppNode[]): number[] {
  if (children.length === 0) return [];
  const raw = children.map(childWeight);
  const sum = raw.reduce((acc, value) => acc + value, 0);
  if (sum <= 0) return children.map(() => 1 / children.length);
  return raw.map((value) => value / sum);
}

/**
 * Project a `herdr-app` layout `Node` tree into Thyra's `PaneLayout` (`panes`
 * + `splits` with cell rectangles).
 */
export function computePaneLayout(args: {
  workspaceId: string;
  tabId: string;
  root: HerdrAppNode;
  focusedPaneId: string;
  zoomedPaneId: string | null;
  area?: Rect;
}): PaneLayout {
  const area = args.area ?? DEFAULT_LAYOUT_AREA;
  const blocks = collectTerminalBlocks(args.root);
  const focusedPaneId = blocks.some((b) => b.paneId === args.focusedPaneId)
    ? args.focusedPaneId
    : (blocks[0]?.paneId ?? "");
  const zoomed =
    args.zoomedPaneId !== null &&
    blocks.some((b) => b.paneId === args.zoomedPaneId);

  if (zoomed && args.zoomedPaneId) {
    return {
      workspace_id: args.workspaceId,
      tab_id: args.tabId,
      zoomed: true,
      area,
      focused_pane_id: args.zoomedPaneId,
      panes: [
        {
          pane_id: args.zoomedPaneId,
          focused: true,
          rect: { ...area },
        },
      ],
      splits: [],
    };
  }

  const panes: LayoutPane[] = [];
  const splits: LayoutSplit[] = [];

  const layoutNode = (node: HerdrAppNode, rect: Rect) => {
    const terminalId = blockTerminalId(node);
    if (terminalId) {
      const paneId = node.id || terminalId;
      panes.push({
        pane_id: paneId,
        focused: paneId === focusedPaneId,
        rect,
      });
      return;
    }
    if (node.type === "stack") {
      const active =
        node.children.find((child) => child.id === node.active) ??
        node.children[0];
      if (active) layoutNode(active, rect);
      return;
    }
    if (node.type !== "row" && node.type !== "column") return;
    const children = node.children.filter((child) => !child.hidden);
    if (children.length === 0) return;
    if (children.length === 1) {
      layoutNode(children[0]!, rect);
      return;
    }

    const weights = normalizedWeights(children);
    const horizontal = node.type === "row";
    let cursor = horizontal ? rect.x : rect.y;
    const totalSpan = horizontal ? rect.width : rect.height;
    const end = cursor + totalSpan;

    // Clients project a binary split tree: each split names the area it
    // divides and the share of its first part, ancestors before descendants.
    // An n-way row or column becomes a chain (first child | the rest).
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const last = i === children.length - 1;
      const remaining = end - cursor;
      const span = last
        ? Math.max(1, remaining)
        : Math.min(
            Math.max(1, Math.round(totalSpan * weights[i]!)),
            Math.max(1, remaining - 1),
          );
      if (!last) {
        splits.push({
          id: `${node.id || "split"}:${i}`,
          direction: horizontal ? "right" : "down",
          ratio: remaining > 1 ? span / remaining : 0.5,
          rect: horizontal
            ? { x: cursor, y: rect.y, width: remaining, height: rect.height }
            : { x: rect.x, y: cursor, width: rect.width, height: remaining },
        });
      }
      const childRect: Rect = horizontal
        ? { x: cursor, y: rect.y, width: span, height: rect.height }
        : { x: rect.x, y: cursor, width: rect.width, height: span };
      layoutNode(child, childRect);
      cursor += span;
    }
  };

  layoutNode(args.root, area);

  return {
    workspace_id: args.workspaceId,
    tab_id: args.tabId,
    zoomed: false,
    area,
    focused_pane_id: focusedPaneId,
    panes,
    splits,
  };
}

export function createTerminalBlock(
  paneId: string,
  terminalId: string,
  weight?: number,
): HerdrAppNode {
  return {
    id: paneId,
    type: "block",
    content: { terminal: terminalId },
    ...(weight !== undefined ? { size: { weight } } : {}),
  };
}

/**
 * Split a pane block inside a `herdr-app` layout tree along `"right" | "left" |
 * "down" | "up"` (or `"horizontal" | "vertical"` aliases).
 */
export function splitNodeInTree(args: {
  root: HerdrAppNode;
  targetPaneId: string;
  direction: string;
  newPaneId: string;
  newTerminalId: string;
  containerId: string;
  ratio?: number;
}): { root: HerdrAppNode; inserted: boolean } {
  const dir = args.direction.toLowerCase();
  const axis: "row" | "column" =
    dir === "down" || dir === "up" || dir === "vertical" ? "column" : "row";
  const before = dir === "left" || dir === "up";
  const clampedRatio =
    typeof args.ratio === "number" &&
    Number.isFinite(args.ratio) &&
    args.ratio > 0.05 &&
    args.ratio < 0.95
      ? args.ratio
      : 0.5;
  const firstWeight = before ? 1 - clampedRatio : clampedRatio;
  const secondWeight = before ? clampedRatio : 1 - clampedRatio;

  let inserted = false;

  const visit = (node: HerdrAppNode): HerdrAppNode => {
    const tid = blockTerminalId(node);
    const paneId = node.id || tid;
    if (tid && paneId === args.targetPaneId) {
      inserted = true;
      const existing: HerdrAppNode = {
        ...node,
        size: { weight: before ? secondWeight : firstWeight },
      };
      const fresh = createTerminalBlock(
        args.newPaneId,
        args.newTerminalId,
        before ? firstWeight : secondWeight,
      );
      return {
        id: args.containerId,
        type: axis,
        ...(node.size ? { size: node.size } : {}),
        children: before ? [fresh, existing] : [existing, fresh],
      };
    }

    if (
      node.type === "row" ||
      node.type === "column" ||
      node.type === "stack"
    ) {
      // If splitting directly along the parent's own axis, insert sibling in place.
      if (node.type === axis) {
        const idx = node.children.findIndex((child) => {
          const cTid = blockTerminalId(child);
          return cTid !== null && (child.id || cTid) === args.targetPaneId;
        });
        if (idx !== -1) {
          inserted = true;
          const target = node.children[idx]!;
          const targetWeight = childWeight(target);
          const nextChildren = [...node.children];
          const updatedTarget: HerdrAppNode = {
            ...target,
            size: {
              weight: targetWeight * (before ? secondWeight : firstWeight),
            },
          };
          const fresh = createTerminalBlock(
            args.newPaneId,
            args.newTerminalId,
            targetWeight * (before ? firstWeight : secondWeight),
          );
          if (before) {
            nextChildren.splice(idx, 1, fresh, updatedTarget);
          } else {
            nextChildren.splice(idx, 1, updatedTarget, fresh);
          }
          return { ...node, children: nextChildren };
        }
      }
      const nextChildren = node.children.map((child) =>
        inserted ? child : visit(child),
      );
      return inserted ? { ...node, children: nextChildren } : node;
    }

    return node;
  };

  const nextRoot = visit(args.root);
  return { root: nextRoot, inserted };
}

/**
 * Remove a pane block from a `herdr-app` layout tree, collapsing single-child
 * row/column wrappers cleanly.
 */
export function removeNodeFromTree(
  root: HerdrAppNode,
  targetPaneId: string,
): { root: HerdrAppNode | null; removed: boolean } {
  let removed = false;

  const visit = (node: HerdrAppNode): HerdrAppNode | null => {
    const tid = blockTerminalId(node);
    if (tid && (node.id || tid) === targetPaneId) {
      removed = true;
      return null;
    }
    if (
      node.type === "row" ||
      node.type === "column" ||
      node.type === "stack"
    ) {
      const nextChildren: HerdrAppNode[] = [];
      for (const child of node.children) {
        const visited = visit(child);
        if (visited) nextChildren.push(visited);
      }
      if (nextChildren.length === 0) return null;
      if (nextChildren.length === 1 && node.type !== "stack") {
        const sole = nextChildren[0]!;
        return node.size ? { ...sole, size: node.size } : sole;
      }
      return { ...node, children: nextChildren };
    }
    return node;
  };

  const next = visit(root);
  return { root: next, removed };
}

/** Swap the terminal contents of two panes in place. */
export function swapPanesInTree(
  root: HerdrAppNode,
  paneIdA: string,
  paneIdB: string,
): { root: HerdrAppNode; swapped: boolean } {
  const blocks = collectTerminalBlocks(root);
  const a = blocks.find((b) => b.paneId === paneIdA);
  const b = blocks.find((b) => b.paneId === paneIdB);
  if (!a || !b || a.paneId === b.paneId) {
    return { root, swapped: false };
  }

  const visit = (node: HerdrAppNode): HerdrAppNode => {
    const tid = blockTerminalId(node);
    const pid = node.id || tid;
    if (tid && pid === paneIdA) {
      return { ...node, id: b.paneId, content: { terminal: b.terminalId } };
    }
    if (tid && pid === paneIdB) {
      return { ...node, id: a.paneId, content: { terminal: a.terminalId } };
    }
    if (
      node.type === "row" ||
      node.type === "column" ||
      node.type === "stack"
    ) {
      return { ...node, children: node.children.map(visit) };
    }
    return node;
  };

  return { root: visit(root), swapped: true };
}

/** Adjust sibling weights around a pane along a cardinal direction. */
export function resizePaneInTree(
  root: HerdrAppNode,
  paneId: string,
  direction: string,
  amount = 5,
): { root: HerdrAppNode; resized: boolean } {
  const dir = direction.toLowerCase();
  const axis: "row" | "column" =
    dir === "up" || dir === "down" ? "column" : "row";
  const delta = Math.max(0.02, Math.min(0.4, Math.abs(amount) / 100));
  const grow = dir === "right" || dir === "down";
  let resized = false;

  const containsPane = (node: HerdrAppNode): boolean =>
    collectTerminalBlocks(node).some((b) => b.paneId === paneId);

  const visit = (node: HerdrAppNode): HerdrAppNode => {
    if (node.type === "row" || node.type === "column") {
      if (node.type === axis && node.children.length > 1) {
        const idx = node.children.findIndex(containsPane);
        if (idx !== -1) {
          const neighborIdx =
            idx < node.children.length - 1 ? idx + 1 : idx - 1;
          const weights = normalizedWeights(node.children);
          const sign = (grow ? 1 : -1) * (neighborIdx > idx ? 1 : -1);
          const wA = weights[idx]!;
          const wB = weights[neighborIdx]!;
          const pairSum = wA + wB;
          const nextA = Math.max(
            0.1 * pairSum,
            Math.min(0.9 * pairSum, wA + sign * delta),
          );
          const nextB = Math.max(0.1 * pairSum, pairSum - nextA);
          const nextChildren = node.children.map((child, i) => ({
            ...child,
            size: {
              weight:
                i === idx ? nextA : i === neighborIdx ? nextB : weights[i]!,
            },
          }));
          resized = true;
          return { ...node, children: nextChildren };
        }
      }
      const nextChildren = node.children.map((child) =>
        resized ? child : visit(child),
      );
      return resized ? { ...node, children: nextChildren } : node;
    }
    return node;
  };

  return { root: visit(root), resized };
}

/** Find the nearest pane in a cardinal direction using layout rects. */
export function findDirectionalNeighbor(
  layout: PaneLayout,
  paneId: string,
  direction: string,
): string | null {
  const current = layout.panes.find((p) => p.pane_id === paneId);
  if (!current) return null;
  const dir = direction.toLowerCase();
  const cx = current.rect.x + current.rect.width / 2;
  const cy = current.rect.y + current.rect.height / 2;

  let best: { id: string; score: number } | null = null;
  for (const candidate of layout.panes) {
    if (candidate.pane_id === paneId) continue;
    const tx = candidate.rect.x + candidate.rect.width / 2;
    const ty = candidate.rect.y + candidate.rect.height / 2;
    let primary: number;
    let secondary: number;
    if (dir === "left") {
      if (tx >= cx) continue;
      primary = cx - tx;
      secondary = Math.abs(ty - cy);
    } else if (dir === "right") {
      if (tx <= cx) continue;
      primary = tx - cx;
      secondary = Math.abs(ty - cy);
    } else if (dir === "up") {
      if (ty >= cy) continue;
      primary = cy - ty;
      secondary = Math.abs(tx - cx);
    } else if (dir === "down") {
      if (ty <= cy) continue;
      primary = ty - cy;
      secondary = Math.abs(tx - cx);
    } else {
      return null;
    }
    const score = primary + secondary * 2;
    if (!best || score < best.score) {
      best = { id: candidate.pane_id, score };
    }
  }
  return best?.id ?? null;
}

const TITLE_SPINNER_PREFIX =
  /^[\s\u2800-\u28ff\u25d0-\u25d3\u25f0-\u25f7\u2733\u2736\u273b\u273d\u2722-\u2727\u25cf\u25cb\u25c6\u25c7\u2022\u23f3\u26a0\u2705\u2714\u274c\u23fa\u23f8\u25b6*\u00b7]+/;

export function stripTerminalTitleSpinner(title: string): string {
  return title.replace(TITLE_SPINNER_PREFIX, "").trim();
}

const ROOT_SHELL_NAMES = new Set([
  "bash",
  "zsh",
  "sh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "tcsh",
  "csh",
  "nu",
  "elvish",
  "pwsh",
  "powershell",
]);

function normalizeForegroundName(name: string | undefined): string {
  return (name ?? "").trim().replace(/^-/, "").toLowerCase();
}

function inferAgentFromTerminal(terminal: HcTerminal): string | undefined {
  if (terminal.state === "finished") return undefined;
  const statusApp = terminal.status?.app?.trim();
  if (statusApp) return statusApp;
  const fgName = normalizeForegroundName(terminal.foreground?.name);
  const fgArgv = (terminal.foreground?.argv ?? []).join(" ").toLowerCase();
  if (fgName === "claude" || fgArgv.includes("claude")) return "claude-code";
  if (fgName === "codex" || fgArgv.includes("codex")) return "codex";
  if (fgName === "grok" || fgArgv.includes("grok")) return "grok";
  if (fgName === "cursor-agent" || fgArgv.includes("cursor-agent"))
    return "cursor";
  if (fgName === "gemini" || fgArgv.includes("gemini")) return "gemini";
  if (fgName === "aider" || fgArgv.includes("aider")) return "aider";
  // Once an agent that previously reported status has exited back to an
  // interactive shell, do not keep attributing the pane to its launch template.
  if (fgName && ROOT_SHELL_NAMES.has(fgName) && terminal.reported) {
    return undefined;
  }
  const template = terminal.template?.trim();
  if (template) return template;
  return undefined;
}

/**
 * Claude Code keeps reporting `working` after its turn ends while background
 * shells or agents run, with a message like "3 shells still running"; during
 * a turn the message is the current activity instead.
 */
const BACKGROUND_ONLY_MESSAGE = /^\d+\s.*\bstill running\.?$/i;

export function agentStatusFromTerminal(terminal: HcTerminal): string {
  const state = terminal.status?.state;
  if (
    state === "working" &&
    BACKGROUND_ONLY_MESSAGE.test(terminal.status?.msg?.trim() ?? "")
  ) {
    return "background";
  }
  if (
    state === "working" ||
    state === "blocked" ||
    state === "done" ||
    state === "idle" ||
    state === "error"
  ) {
    return state;
  }
  return "idle";
}

const STATUS_PRIORITY: Record<string, number> = {
  blocked: 5,
  error: 4,
  working: 3,
  background: 2,
  done: 1,
  idle: 0,
};

export function aggregateAgentStatus(statuses: Iterable<string>): string {
  let best = "idle";
  let bestRank = 0;
  for (const status of statuses) {
    const rank = STATUS_PRIORITY[status] ?? 0;
    if (rank > bestRank) {
      best = status;
      bestRank = rank;
    }
  }
  return best;
}

export interface TopologyFocusState {
  workspaceId: string | null;
  tabByWorkspace: Map<string, string>;
  paneByTab: Map<string, string>;
  zoomedByTab: Map<string, string>;
}

export interface ProjectedTopology {
  workspaces: Workspace[];
  tabs: Tab[];
  panes: Pane[];
  paneTerminalMap: Map<string, string>;
  terminalPaneMap: Map<string, string>;
  paneLocationMap: Map<string, { workspaceId: string; tabId: string }>;
  tabRoots: Map<string, HerdrAppNode>;
}

/**
 * Combine `doc("herdr-app")` with the live `hc` terminal table to build
 * Thyra's full Workspace / Tab / Pane projection.
 *
 * Terminals running in `hc` that are not yet referenced in `doc("herdr-app")`
 * (e.g. spawned via CLI `hc run`) appear in an implicit workspace so every
 * live terminal is always visible and controllable.
 */
export function projectTopology(args: {
  doc: HerdrAppDocument;
  terminals: HcTerminal[];
  focus: TopologyFocusState;
  machine?: string | null;
  revision: number;
  /** What each terminal's agent has asked to be told about. */
  waits?: ReadonlyMap<string, readonly PaneWait[]>;
}): ProjectedTopology {
  const terminalById = new Map<string, HcTerminal>();
  for (const term of args.terminals) {
    if (term.state === "finished" && term.rm) continue;
    if (args.machine) {
      const prefix = `${args.machine}/`;
      if (!term.address.startsWith(prefix)) continue;
      terminalById.set(term.address, term);
    } else if (!term.address.includes("/")) {
      terminalById.set(term.address, term);
    }
  }

  const placedTerminals = new Set<string>();
  const workspaces: Workspace[] = [];
  const tabs: Tab[] = [];
  const panes: Pane[] = [];
  const paneTerminalMap = new Map<string, string>();
  const terminalPaneMap = new Map<string, string>();
  const paneLocationMap = new Map<
    string,
    { workspaceId: string; tabId: string }
  >();
  const tabRoots = new Map<string, HerdrAppNode>();

  const toPane = (
    paneId: string,
    terminalId: string,
    workspaceId: string,
    tabId: string,
    focused: boolean,
    term: HcTerminal | undefined,
    spaceFolder: string,
  ): Pane => {
    const labels = term?.labels ?? {};
    const agent = term ? inferAgentFromTerminal(term) : undefined;
    const reported = term ? agentStatusFromTerminal(term) : "idle";
    // A wait older than the terminal belongs to one whose id was reused.
    const waits = ["idle", "done", "background"].includes(reported)
      ? args.waits
          ?.get(terminalId)
          ?.filter(
            ({ since }) => !since || !term || !(since < term.created_ms - 1000),
          )
      : undefined;
    const status = waits?.length ? "background" : reported;
    const title = term?.title || term?.status?.title || undefined;
    const stripped = title ? stripTerminalTitleSpinner(title) : undefined;
    const cwd = term?.cwd || spaceFolder || undefined;
    const fgCwd = term?.foreground?.cwd || undefined;
    const customLabel = labels["herdr.label"] || term?.name || undefined;
    return {
      pane_id: paneId,
      terminal_id: terminalId,
      ...(term?.state === "live" && Number.isSafeInteger(term.created_ms)
        ? { terminal_created_ms: term.created_ms }
        : {}),
      workspace_id: workspaceId,
      tab_id: tabId,
      focused,
      ...(cwd ? { cwd } : {}),
      ...(fgCwd ? { foreground_cwd: fgCwd } : {}),
      ...(agent ? { agent, display_agent: agent } : {}),
      agent_status: status,
      ...(waits?.length ? { waiting_for: waits } : {}),
      ...(title ? { title, terminal_title: title } : {}),
      ...(stripped ? { terminal_title_stripped: stripped } : {}),
      ...(customLabel ? { label: customLabel } : {}),
      ...(Object.keys(labels).length > 0 ? { state_labels: labels } : {}),
      ...(typeof term?.status_ms === "number"
        ? { last_activity_at: term.status_ms }
        : typeof term?.created_ms === "number"
          ? { last_activity_at: term.created_ms }
          : {}),
      revision: args.revision,
    };
  };

  const spaceIds = args.doc.spaces.map((s) => s.id);
  const spaceById = new Map(args.doc.spaces.map((s) => [s.id, s]));
  const parents = workspaceParents(args.doc.spaces);
  const focusedWorkspaceId =
    args.focus.workspaceId && spaceIds.includes(args.focus.workspaceId)
      ? args.focus.workspaceId
      : (spaceIds[0] ?? STANDALONE_SPACE_ID);

  for (let sIdx = 0; sIdx < args.doc.spaces.length; sIdx++) {
    const space = args.doc.spaces[sIdx]!;
    const workspaceId = space.id;
    const wsFocused = workspaceId === focusedWorkspaceId;
    const tabIds = space.tabs.map((t) => t.id);
    const activeTabId =
      args.focus.tabByWorkspace.get(workspaceId) &&
      tabIds.includes(args.focus.tabByWorkspace.get(workspaceId)!)
        ? args.focus.tabByWorkspace.get(workspaceId)!
        : tabIds[0];

    const wsStatuses: string[] = [];
    let wsPaneCount = 0;
    let firstCwd = space.folder || undefined;

    for (let tIdx = 0; tIdx < space.tabs.length; tIdx++) {
      const tab = space.tabs[tIdx]!;
      const tabId = tab.id;
      const tabFocused = tabId === activeTabId;

      const allBlocks = collectTerminalBlocks(tab.root);
      const liveBlocks: typeof allBlocks = [];
      let liveRoot: HerdrAppNode | null = tab.root;
      for (const block of allBlocks) {
        const qualifiedTerminal = qualifyAddress(
          block.terminalId,
          args.machine,
        );
        placedTerminals.add(qualifiedTerminal);
        const term = terminalById.get(qualifiedTerminal);
        if (!term || term.state !== "live") {
          if (liveRoot) {
            liveRoot = removeNodeFromTree(liveRoot, block.paneId).root;
          }
          continue;
        }
        liveBlocks.push(block);
      }
      if (liveBlocks.length === 0 || !liveRoot) continue;
      tabRoots.set(tabId, liveRoot);

      const focusedPaneId =
        args.focus.paneByTab.get(tabId) &&
        liveBlocks.some((b) => b.paneId === args.focus.paneByTab.get(tabId))
          ? args.focus.paneByTab.get(tabId)!
          : (liveBlocks[0]?.paneId ?? "");

      const tabStatuses: string[] = [];
      for (const block of liveBlocks) {
        const qualifiedTerminal = qualifyAddress(
          block.terminalId,
          args.machine,
        );
        const term = terminalById.get(qualifiedTerminal);
        const paneId = block.paneId;
        const pane = toPane(
          paneId,
          qualifiedTerminal,
          workspaceId,
          tabId,
          wsFocused && tabFocused && paneId === focusedPaneId,
          term,
          space.folder,
        );
        if (!firstCwd && pane.cwd) firstCwd = pane.cwd;
        panes.push(pane);
        paneTerminalMap.set(paneId, qualifiedTerminal);
        terminalPaneMap.set(qualifiedTerminal, paneId);
        paneLocationMap.set(paneId, { workspaceId, tabId });
        tabStatuses.push(pane.agent_status);
        wsStatuses.push(pane.agent_status);
        wsPaneCount++;
      }

      tabs.push({
        tab_id: tabId,
        workspace_id: workspaceId,
        number: tabs.filter((t) => t.workspace_id === workspaceId).length + 1,
        label: tab.name || `Tab ${tIdx + 1}`,
        focused: tabFocused,
        pane_count: liveBlocks.length,
        agent_status: aggregateAgentStatus(tabStatuses),
      });
    }

    const wsTabs = tabs.filter((t) => t.workspace_id === workspaceId);
    if (wsTabs.length === 0) continue;
    const effectiveActiveTabId =
      activeTabId && wsTabs.some((t) => t.tab_id === activeTabId)
        ? activeTabId
        : wsTabs[0]!.tab_id;
    if (!wsTabs.some((t) => t.focused)) {
      wsTabs[0]!.focused = true;
    }

    const group = workspaceGroupPath(
      spaceById.get(outermostWorkspace(parents, workspaceId))?.group,
    );
    const parent = parents.get(workspaceId);
    workspaces.push({
      workspace_id: workspaceId,
      number: workspaces.length + 1,
      label: space.name || workspaceId,
      focused: wsFocused,
      pane_count: wsPaneCount,
      tab_count: wsTabs.length,
      ...(firstCwd ? { cwd: firstCwd } : {}),
      ...(group ? { group } : {}),
      ...(parent ? { parent } : {}),
      active_tab_id: effectiveActiveTabId,
      agent_status: aggregateAgentStatus(wsStatuses),
    });
  }

  // A parent without terminals is not shown, so neither is the nesting.
  const shown = new Set(workspaces.map((w) => w.workspace_id));
  for (const workspace of workspaces)
    if (workspace.parent && !shown.has(workspace.parent))
      delete workspace.parent;

  // Expose any live `hc` terminals not yet referenced in `doc("herdr-app")`.
  const unplaced = [...terminalById.values()]
    .filter((t) => !placedTerminals.has(t.address) && t.state === "live")
    .sort((a, b) => a.created_ms - b.created_ms);

  if (unplaced.length > 0) {
    const wsFocused =
      workspaces.length === 0 || focusedWorkspaceId === STANDALONE_SPACE_ID;
    const focusedPaneId =
      args.focus.paneByTab.get(STANDALONE_TAB_ID) &&
      unplaced.some(
        (t) => t.address === args.focus.paneByTab.get(STANDALONE_TAB_ID),
      )
        ? args.focus.paneByTab.get(STANDALONE_TAB_ID)!
        : unplaced[0]!.address;

    const standaloneBlocks: HerdrAppNode[] = [];
    const statuses: string[] = [];

    for (const term of unplaced) {
      const paneId = term.address;
      const pane = toPane(
        paneId,
        term.address,
        STANDALONE_SPACE_ID,
        STANDALONE_TAB_ID,
        wsFocused && paneId === focusedPaneId,
        term,
        term.cwd,
      );
      panes.push(pane);
      paneTerminalMap.set(paneId, term.address);
      terminalPaneMap.set(term.address, paneId);
      paneLocationMap.set(paneId, {
        workspaceId: STANDALONE_SPACE_ID,
        tabId: STANDALONE_TAB_ID,
      });
      statuses.push(pane.agent_status);
      standaloneBlocks.push(createTerminalBlock(paneId, term.address, 1));
    }

    tabRoots.set(
      STANDALONE_TAB_ID,
      standaloneBlocks.length === 1
        ? standaloneBlocks[0]!
        : { id: "hc-standalone-root", type: "row", children: standaloneBlocks },
    );

    tabs.push({
      tab_id: STANDALONE_TAB_ID,
      workspace_id: STANDALONE_SPACE_ID,
      number: 1,
      label: "Terminals",
      focused: true,
      pane_count: unplaced.length,
      agent_status: aggregateAgentStatus(statuses),
    });

    workspaces.push({
      workspace_id: STANDALONE_SPACE_ID,
      number: workspaces.length + 1,
      label: "Terminals",
      focused: wsFocused,
      pane_count: unplaced.length,
      tab_count: 1,
      ...(unplaced[0]?.cwd ? { cwd: unplaced[0].cwd } : {}),
      active_tab_id: STANDALONE_TAB_ID,
      agent_status: aggregateAgentStatus(statuses),
    });
  }

  return {
    workspaces,
    tabs,
    panes,
    paneTerminalMap,
    terminalPaneMap,
    paneLocationMap,
    tabRoots,
  };
}
