import { describe, expect, test } from "bun:test";
import {
  parentTreeItemIndex,
  treeKeyboardAction,
  workspaceTreeItemIsTabStop,
} from "./treeKeyboard";

describe("tree row keyboard actions", () => {
  test("recognizes activation, navigation, and context-menu keys", () => {
    expect(treeKeyboardAction("Enter")).toBe("activate");
    expect(treeKeyboardAction(" ")).toBe("activate");
    expect(treeKeyboardAction("ArrowDown")).toBe("next");
    expect(treeKeyboardAction("ArrowLeft")).toBe("collapse");
    expect(treeKeyboardAction("ContextMenu")).toBe("context-menu");
    expect(treeKeyboardAction("F10", true)).toBe("context-menu");
    expect(treeKeyboardAction("F10", false)).toBeNull();
  });

  test("keeps a collapsed ancestor tabbable when it hides the active item", () => {
    expect(
      workspaceTreeItemIsTabStop({
        workspaceFocused: false,
        activeChildShown: false,
        collapsed: true,
        hiddenDescendantActive: true,
      }),
    ).toBe(true);
    expect(
      workspaceTreeItemIsTabStop({
        workspaceFocused: true,
        activeChildShown: true,
        collapsed: false,
        hiddenDescendantActive: false,
      }),
    ).toBe(false);
    expect(
      workspaceTreeItemIsTabStop({
        workspaceFocused: true,
        activeChildShown: false,
        collapsed: false,
        hiddenDescendantActive: false,
      }),
    ).toBe(true);
  });

  test("finds the row one level up for ArrowLeft", () => {
    // workspace, tab heading, session, session, workspace, session
    const levels = [1, 2, 3, 3, 1, 2];
    expect(parentTreeItemIndex(levels, 3)).toBe(1);
    expect(parentTreeItemIndex(levels, 1)).toBe(0);
    expect(parentTreeItemIndex(levels, 5)).toBe(4);
    expect(parentTreeItemIndex(levels, 4)).toBe(-1);
    expect(parentTreeItemIndex(levels, 9)).toBe(-1);
  });
});
