import type { KeyboardEvent } from "react";

export type TreeKeyboardAction =
  | "activate"
  | "context-menu"
  | "next"
  | "previous"
  | "first"
  | "last"
  | "expand"
  | "collapse"
  | null;

export function treeKeyboardAction(
  key: string,
  shiftKey = false,
): TreeKeyboardAction {
  if (key === "Enter" || key === " ") return "activate";
  if (key === "ContextMenu" || (shiftKey && key === "F10")) {
    return "context-menu";
  }
  if (key === "ArrowDown") return "next";
  if (key === "ArrowUp") return "previous";
  if (key === "Home") return "first";
  if (key === "End") return "last";
  if (key === "ArrowRight") return "expand";
  if (key === "ArrowLeft") return "collapse";
  return null;
}

export function workspaceTreeItemIsTabStop({
  workspaceFocused,
  activeChildShown,
  collapsed,
  hiddenDescendantActive,
}: {
  workspaceFocused: boolean;
  activeChildShown: boolean;
  collapsed: boolean;
  hiddenDescendantActive: boolean;
}): boolean {
  if (collapsed) {
    return workspaceFocused || activeChildShown || hiddenDescendantActive;
  }
  return workspaceFocused && !activeChildShown;
}

/** The tree's rows in document order, as arrow keys walk them. */
function treeItems(current: HTMLElement): HTMLElement[] {
  const tree = current.closest<HTMLElement>("[role='tree']");
  if (!tree) return [];
  return Array.from(
    tree.querySelectorAll<HTMLElement>("[role='treeitem']"),
  ).filter((item) => item.getAttribute("aria-hidden") !== "true");
}

function moveTreeFocus(current: HTMLElement, target: HTMLElement) {
  current.tabIndex = -1;
  target.tabIndex = 0;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "nearest" });
}

function focusTreeItem(
  current: HTMLElement,
  action: "next" | "previous" | "first" | "last",
): boolean {
  const items = treeItems(current);
  const index = items.indexOf(current);
  if (index < 0 || items.length === 0) return false;
  let targetIndex = index;
  switch (action) {
    case "first":
      targetIndex = 0;
      break;
    case "last":
      targetIndex = items.length - 1;
      break;
    case "next":
      targetIndex = Math.min(items.length - 1, index + 1);
      break;
    case "previous":
      targetIndex = Math.max(0, index - 1);
      break;
  }
  const target = items[targetIndex];
  if (!target || target === current) return false;
  moveTreeFocus(current, target);
  return true;
}

/** The nearest earlier item one level up, or -1 at the top level. */
export function parentTreeItemIndex(
  levels: readonly number[],
  index: number,
): number {
  const level = levels[index];
  if (level === undefined) return -1;
  for (let candidate = index - 1; candidate >= 0; candidate--) {
    if ((levels[candidate] ?? level) < level) return candidate;
  }
  return -1;
}

/** Move focus to the row that holds `current` (ArrowLeft on a leaf). */
function focusTreeParent(current: HTMLElement): boolean {
  const items = treeItems(current);
  const parent =
    items[
      parentTreeItemIndex(
        items.map((item) => Number(item.getAttribute("aria-level")) || 1),
        items.indexOf(current),
      )
    ];
  if (!parent) return false;
  moveTreeFocus(current, parent);
  return true;
}

function keyboardContextMenuPoint(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  return {
    x: Math.min(rect.right, rect.left + 28),
    y: rect.top + rect.height / 2,
  };
}

/** One key on a focused row. `collapsed` is undefined where nothing folds. */
export function handleTreeRowKey(
  event: KeyboardEvent<HTMLElement>,
  row: {
    collapsed?: boolean;
    onCollapsedChange?: (collapsed: boolean) => void;
    onActivate: () => void;
    onOpenMenu: (x: number, y: number) => void;
  },
) {
  const current = event.currentTarget;
  if (event.target !== current) return;
  const action = treeKeyboardAction(event.key, event.shiftKey);
  if (!action) return;
  event.preventDefault();
  if (action === "activate" || action === "context-menu") {
    event.stopPropagation();
    if (action === "activate") return row.onActivate();
    const point = keyboardContextMenuPoint(current);
    row.onOpenMenu(point.x, point.y);
  } else if (action === "expand") {
    if (row.collapsed) row.onCollapsedChange?.(false);
    else focusTreeItem(current, "next");
  } else if (action === "collapse") {
    if (row.collapsed === false) row.onCollapsedChange?.(true);
    else focusTreeParent(current);
  } else focusTreeItem(current, action);
}
