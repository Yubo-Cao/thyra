import { describe, expect, test } from "bun:test";
import type { Workspace } from "./types";
import {
  type Arrangement,
  arrangedWorkspaces,
  dropInTree,
  moveChoices,
  moveInto,
  moveToGroup,
  workspaceGroupPaths,
} from "./workspaceGroupEdits";
import {
  buildWorkspaceTree,
  nestedIn,
  type TreeDropPosition,
  type TreeItemRef,
  type WorkspaceTreeNode,
} from "./workspaceGroups";

/** "a:Research/x b c:Research d<b" -> in that order, d nested in b. */
function list(spec: string): Workspace[] {
  return spec.split(" ").map((item, index) => {
    const [filed, parent] = item.split("<");
    const [id, group] = filed!.split(":");
    return {
      workspace_id: id!,
      number: index + 1,
      label: id!,
      focused: false,
      pane_count: 1,
      tab_count: 1,
      agent_status: "idle",
      ...(group ? { group } : {}),
      ...(parent ? { parent } : {}),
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

/** Folders as "R(...)", what is nested in a workspace as "a[...]". */
function outline(workspaces: Workspace[], pins: string[] = []): string {
  const { nodes, childrenByParent } = build(workspaces, pins);
  const row = (w: Workspace): string => {
    const children = childrenByParent.get(w.workspace_id);
    return `${w.workspace_id}${children ? `[${children.map(row).join(" ")}]` : ""}`;
  };
  const rows = (list: WorkspaceTreeNode[]): string =>
    list
      .map((node) =>
        node.kind === "workspace"
          ? row(node.workspace)
          : `${node.name}(${rows(node.nodes)})`,
      )
      .join(" ");
  return rows(nodes);
}

const build = (workspaces: Workspace[], pins: string[] = []) =>
  buildWorkspaceTree(workspaces, new Set(pins));

function arrange(workspaces: Workspace[], change: Arrangement | null): string {
  if (!change) return "unchanged";
  return outline(arrangedWorkspaces(workspaces, change));
}

describe("workspace folders", () => {
  test("nest to any depth and stand where their first workspace does", () => {
    const workspaces = list("a b:R/x c d:R e:P/q/r f:R/x");
    expect(outline(workspaces)).toBe("a R(x(b f) d) c P(q(r(e)))");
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
    expect(outline(workspaces, ["workspace:c"])).toBe("a R(c b)");
  });

  test("a worktree stays under its checkout and moves with it", () => {
    const [a, b, c] = list("a:R b c:Elsewhere") as [
      Workspace,
      Workspace,
      Workspace,
    ];
    const workspaces = [linked(a), b, linked(c, "a")];
    const tree = build(workspaces);
    expect(outline(workspaces)).toBe("R(a[c]) b");
    expect(tree.groups.get("R")!.workspaces).toHaveLength(2);
    expect(moveToGroup(tree, { workspaceId: "a" }, "P")?.workspaces).toEqual([
      { workspace_id: "a", group: "P", parent: "" },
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

type Drop = [
  item: TreeItemRef,
  target: TreeItemRef | null,
  position: TreeDropPosition,
];

describe("nested workspaces", () => {
  const w = (workspaceId: string) => ({ workspaceId });
  const R = { group: "R" };
  const change = (workspaces: Workspace[], ...args: Drop) =>
    dropInTree(build(workspaces), workspaces, ...args);
  const drop = (spec: string, ...args: Drop) => {
    const workspaces = list(spec);
    return arrange(workspaces, change(workspaces, ...args));
  };

  test("show under their parent to any depth and count in its folder", () => {
    const workspaces = list("c<b a:R b<a d x<gone hc-terminals");
    const tree = build(workspaces);
    expect(outline(workspaces)).toBe("R(a[b[c]]) d x hc-terminals");
    expect(tree.groups.get("R")!.workspaces.map((o) => o.workspace_id)).toEqual(
      ["a", "b", "c"],
    );
    expect(tree.groupOf.get("c")).toBe("R");
    expect(nestedIn(tree.childrenByParent, "a").map((o) => o.label)).toEqual([
      "b",
      "c",
    ]);
  });

  test("a pin leads its siblings and stays nested", () => {
    expect(outline(list("a b<a c<a"), ["workspace:c"])).toBe("a[c b]");
  });

  test("a loop is shown at the top level", () => {
    expect(outline(list("a<b b<a c<a d<d"))).toBe("a[c] b d");
  });

  test("nesting wins over a worktree's checkout, beside its worktrees", () => {
    const [a, b, c, d] = list("a b c<a d") as [
      Workspace,
      Workspace,
      Workspace,
      Workspace,
    ];
    const main = linked(a);
    expect(outline([main, linked(b, "a"), c, d])).toBe("a[b c] d");
    expect(outline([main, linked({ ...b, parent: "d" }, "a"), c, d])).toBe(
      "a[c] d[b]",
    );
    // The checkout inside its own worktree.
    expect(outline([{ ...main, parent: "b" }, linked(b, "a"), c, d])).toBe(
      "b[a[c]] d",
    );
  });

  test("dropping into a workspace nests last in it", () => {
    expect(drop("a b c", w("a"), w("c"), "into")).toBe("b c[a]");
    expect(drop("a b<a c<b d<a e", w("e"), w("a"), "into")).toBe("a[b[c] d e]");
    expect(drop("a b<a c<a", w("b"), w("a"), "into")).toBe("a[c b]");
    expect(drop("a b<a c", w("a"), w("c"), "into")).toBe("c[a[b]]");
    expect(change(list("a:R b c<b"), w("b"), w("a"), "into")).toEqual({
      workspaces: [
        { workspace_id: "b", group: "R", parent: "a" },
        { workspace_id: "c", group: "R" },
      ],
    });
    expect(change(list("a b<a d c"), w("c"), w("a"), "into")).toEqual({
      workspaces: [{ workspace_id: "c", group: "", parent: "a" }],
      before_workspace_id: "d",
    });
  });

  test("dropping beside a nested row shares its parent", () => {
    expect(drop("a b<a c<a d", w("d"), w("c"), "before")).toBe("a[b d c]");
    expect(drop("a b<a c<a d", w("d"), w("b"), "after")).toBe("a[b d c]");
    expect(drop("a b<a c<b", w("c"), w("b"), "before")).toBe("a[c b]");
    expect(drop("a b<a c<b", w("c"), w("a"), "after")).toBe("a[b] c");
  });

  test("dropping on a folder or at the end takes it out", () => {
    expect(drop("a:R b:R<a c", w("b"), R, "into")).toBe("R(a b) c");
    expect(drop("a:R b:R<a c", w("b"), R, "before")).toBe("b R(a) c");
    expect(drop("a b<a c<b d", w("b"), null, "before")).toBe("a d b[c]");
  });

  test("refuses itself, its own nest, its place and loose terminals", () => {
    const spec = "a b<a c<b d hc-terminals";
    for (const [item, target, position] of [
      ["a", "a", "into"],
      ["a", "b", "into"],
      ["a", "c", "into"],
      ["a", "c", "before"],
      ["b", "a", "into"],
      ["d", "hc-terminals", "into"],
      ["hc-terminals", "d", "into"],
    ] as const)
      expect(drop(spec, w(item), w(target), position)).toBe("unchanged");
  });

  test("a folder stays out of workspaces", () => {
    const spec = "a b<a c:R";
    expect(drop(spec, R, w("a"), "into")).toBe("unchanged");
    expect(drop(spec, R, w("b"), "before")).toBe("unchanged");
    expect(drop(spec, R, w("a"), "before")).toBe("R(c) a[b]");
  });

  test("a folder takes what is nested along without naming parents", () => {
    const workspaces = list("a:R b:R<a c");
    const moved = change(workspaces, R, { workspaceId: "c" }, "after");
    expect(moved?.workspaces).toEqual([
      { workspace_id: "a", group: "R" },
      { workspace_id: "b", group: "R" },
    ]);
    expect(arrange(workspaces, moved)).toBe("c R(a[b])");
    expect(arrange(workspaces, moveToGroup(build(workspaces), R, "P/S"))).toBe(
      "P(S(a[b])) c",
    );
  });

  test("a worktree nests elsewhere and goes back under its checkout", () => {
    const [a, b, c, d] = list("a b c d") as [
      Workspace,
      Workspace,
      Workspace,
      Workspace,
    ];
    const workspaces = [linked(a), linked(b, "a"), linked(c, "a"), d];
    expect(change(workspaces, w("b"), null, "before")).toBeNull();
    expect(change(workspaces, w("b"), w("c"), "after")).toEqual({
      workspaces: [{ workspace_id: "b", group: "", parent: "" }],
      before_workspace_id: "d",
    });
    const nested = change(workspaces, w("b"), w("d"), "into");
    expect(arrange(workspaces, nested)).toBe("a[c] d[b]");
    const after = arrangedWorkspaces(workspaces, nested!);
    expect(arrange(after, change(after, w("b"), w("a"), "into"))).toBe(
      "a[c b] d",
    );
  });

  test("the move dialog offers other workspaces, and out", () => {
    const workspaces = list("a:R b:R<a c:R<b d hc-terminals");
    const tree = build(workspaces);
    const names = (item: TreeItemRef, nesting: boolean) =>
      moveChoices(tree, workspaces, item, nesting).map(
        ({ name, depth }) => `${depth} ${name}`,
      );
    expect(names(w("b"), true)).toEqual(["1 R", "2 a", "1 d"]);
    expect(names(w("b"), false)).toEqual(["1 R"]);
    expect(names(R, true)).toEqual([]);
    const move = (to: TreeItemRef) =>
      arrange(workspaces, moveInto(tree, workspaces, w("b"), to));
    expect(move({ group: "" })).toBe("R(a) b[c] d hc-terminals");
    expect(move(R)).toBe("R(a b[c]) d hc-terminals");
    expect(move(w("d"))).toBe("R(a) d[b[c]] hc-terminals");
  });

  test("an arrangement shows at once as the server will leave it", () => {
    const workspaces = list("a b<a c<b d hc-terminals");
    const shown = arrangedWorkspaces(workspaces, {
      workspaces: [{ workspace_id: "a", group: " R / x " }],
      before_workspace_id: null,
    });
    expect(
      shown.map((o) => [o.workspace_id, o.number, o.group, o.parent]),
    ).toEqual([
      ["b", 1, "R/x", "a"],
      ["c", 2, "R/x", "b"],
      ["d", 3, undefined, undefined],
      ["a", 4, "R/x", undefined],
      ["hc-terminals", 5, undefined, undefined],
    ]);
    // Filed away by its folder alone, it leaves its parent.
    expect(
      arrange(workspaces, { workspaces: [{ workspace_id: "b", group: "R" }] }),
    ).toBe("a R(b[c]) d hc-terminals");
  });
});
