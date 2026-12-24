import { expect, test } from "bun:test";
import {
  outermostWorkspace,
  STANDALONE_SPACE_ID,
  workspaceParents,
} from "./workspaceGroup";

test("a parent counts only when it is open and not inside its own child", () => {
  const parents = workspaceParents([
    { id: "a" },
    { id: "b", parent: "a" },
    { id: "c", parent: "b" },
    { id: "lost", parent: "gone" },
    { id: "self", parent: "self" },
    { id: "x", parent: "y" },
    { id: "y", parent: "x" },
    { id: "under-loop", parent: "x" },
    { id: "loose", parent: STANDALONE_SPACE_ID },
    { id: STANDALONE_SPACE_ID, parent: "a" },
  ]);
  expect([...parents]).toEqual([
    ["b", "a"],
    ["c", "b"],
    ["under-loop", "x"],
  ]);
  expect(outermostWorkspace(parents, "c")).toBe("a");
  expect(outermostWorkspace(parents, "lost")).toBe("lost");
});
