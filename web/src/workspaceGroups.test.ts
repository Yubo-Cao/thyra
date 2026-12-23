import { describe, expect, test } from "bun:test";
import type { Workspace } from "./types";
import {
  type Arrangement,
  dropInTree,
  moveToGroup,
  workspaceGroupPaths,
} from "./workspaceGroupEdits";
import { buildWorkspaceTree, type WorkspaceTreeNode } from "./workspaceGroups";

/** "a:Research/x b c:Research" -> workspaces in that order. */
function list(spec: string): Workspace[] {
  return spec.split(" ").map((item, index) => {
    const [id, group] = item.split(":");
    return {
      workspace_id: id!,
      number: index + 1,
      label: id!,
      focused: false,
      pane_count: 1,
      tab_count: 1,
      agent_status: "idle",
      ...(group ? { group } : {}),
    };
  });
}

function linked(workspace: Workspace, parent?: string): Workspace {
  return {
    ...workspace,
    worktree: {
      repo_key: "repo",
      repo_name: "repo",
      repo_root: "/repo",
      checkout_path: `/${workspace.workspace_id}`,
      is_linked_worktree: !!parent,
      ...(parent ? { parent_workspace_id: parent } : {}),
    } as Workspace["worktree"],
  };
}

function outline(nodes: WorkspaceTreeNode[]): string {
  return nodes
    .map((node) =>
      node.kind === "workspace"
        ? node.workspace.workspace_id
        : `${node.name}(${outline(node.nodes)})`,
    )
    .join(" ");
}

const build = (workspaces: Workspace[], pins: string[] = []) =>
  buildWorkspaceTree(workspaces, new Set(pins));

/** The list as the server leaves it after an arrangement. */
function arrange(workspaces: Workspace[], change: Arrangement | null): string {
  if (!change) return "unchanged";
  const groups = new Map(
    change.workspaces.map((each) => [each.workspace_id, each.group]),
  );
  const filed = workspaces.map((w) =>
    groups.has(w.workspace_id)
      ? { ...w, group: groups.get(w.workspace_id)! }
      : w,
  );
  let order = filed;
  if (change.before_workspace_id !== undefined) {
    order = filed.filter((w) => !groups.has(w.workspace_id));
    const at = order.findIndex(
      (w) => w.workspace_id === change.before_workspace_id,
    );
    order.splice(
      at < 0 ? order.length : at,
      0,
      ...change.workspaces.map(
        (each) => filed.find((w) => w.workspace_id === each.workspace_id)!,
      ),
    );
  }
  return outline(build(order.map((w, i) => ({ ...w, number: i + 1 }))).nodes);
}

describe("workspace folders", () => {
  test("nest to any depth and stand where their first workspace does", () => {
    const workspaces = list("a b:R/x c d:R e:P/q/r f:R/x");
    expect(outline(build(workspaces).nodes)).toBe("a R(x(b f) d) c P(q(r(e)))");
    expect(workspaceGroupPaths(workspaces)).toEqual([
      "P",
      "P/q",
      "P/q/r",
      "R",
      "R/x",
    ]);
  });

  test("a pin leads its own folder without moving it", () => {
    const workspaces = list("a b:R c:R");
    expect(outline(build(workspaces, ["workspace:c"]).nodes)).toBe("a R(c b)");
  });

  test("a worktree stays under its checkout and moves with it", () => {
    const [a, b, c] = list("a:R b c:Elsewhere") as [
      Workspace,
      Workspace,
      Workspace,
    ];
    const workspaces = [linked(a), b, linked(c, "a")];
    const tree = build(workspaces);
    expect(outline(tree.nodes)).toBe("R(a) b");
    expect(tree.groups.get("R")!.workspaces).toHaveLength(2);
    expect(moveToGroup(tree, { workspaceId: "a" }, "P")?.workspaces).toEqual([
      { workspace_id: "a", group: "P" },
      { workspace_id: "c", group: "P" },
    ]);
  });

  test("rename, nest and dissolve keep what is inside", () => {
    const workspaces = list("a:R/x b:R c");
    const move = (to: string, group = "R") =>
      arrange(workspaces, moveToGroup(build(workspaces), { group }, to));
    expect(move("S")).toBe("S(x(a) b) c");
    expect(move(" P / R ")).toBe("P(R(x(a) b)) c");
    expect(move("")).toBe("x(a) b c");
    expect(move("R", "R/x")).toBe("R(a b) c");
    expect(move("R")).toBe("unchanged");
  });

  test("dropping files and reorders at once", () => {
    const workspaces = list("a b:R c:R d");
    const tree = build(workspaces);
    const drop = (...args: unknown[]) =>
      arrange(
        workspaces,
        dropInTree(tree, workspaces, ...(args as [never, never, never])),
      );
    const w = (workspaceId: string) => ({ workspaceId });
    const R = { group: "R" };
    expect(drop(w("d"), w("b"), "before")).toBe("a R(d b c)");
    expect(drop(w("a"), w("b"), "after")).toBe("R(b a c) d");
    expect(drop(w("a"), R, "into")).toBe("R(b c a) d");
    expect(drop(w("d"), R, "before")).toBe("a d R(b c)");
    expect(drop(w("b"), null, "before")).toBe("a R(c) d b");
    expect(drop(R, w("a"), "before")).toBe("R(b c) a d");
    expect(drop(R, null, "before")).toBe("a d R(b c)");
    expect(drop(w("a"), w("b"), "before")).toBe("R(a b c) d");
    expect(drop(w("b"), w("c"), "before")).toBe("unchanged");
    expect(drop(R, w("b"), "after")).toBe("unchanged");
  });

  test("the only workspace leaves its folder by dropping before it", () => {
    const workspaces = list("a b:R c");
    const change = dropInTree(
      build(workspaces),
      workspaces,
      { workspaceId: "b" },
      { group: "R" },
      "before",
    );
    expect(arrange(workspaces, change)).toBe("a b c");
  });

  test("terminals without a workspace cannot be filed", () => {
    const workspaces = list("a hc-terminals");
    expect(
      moveToGroup(build(workspaces), { workspaceId: "hc-terminals" }, "R"),
    ).toBeNull();
  });
});
