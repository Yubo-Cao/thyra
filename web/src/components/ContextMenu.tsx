import { workspaceCan } from "../capabilities";
import { useRef, useState } from "react";
import { t } from "../i18n";
import type { Workspace } from "../types";
import { store, useStoreSelector } from "../store";
import { selectPanesWithoutActivity } from "../agentOrder";
import {
  clearTerminalComposerDrafts,
  terminalComposerCloseWarning,
  terminalComposerDraftPaneIds,
} from "../terminalComposer";
import { luckyWorktreeBranchName } from "../luckyName";
import { STANDALONE_SPACE_ID } from "../../../shared/workspaceGroup";
import { dropInTree, moveInto } from "../workspaceGroupEdits";
import type { WorkspaceTreeModel } from "../workspaceGroups";
import { ConfirmDialog, TextInputDialog } from "./ModalDialogs";
import { MoveToFolderDialog } from "./MoveToFolderDialog";
import { WorktreeOpenDialog } from "./WorktreeOpenDialog";
import { worktreeCreationSource } from "../worktree";
import { LazyWorktreeLifecycleDialog as WorktreeLifecycleDialog } from "./LazyWorktreeLifecycleDialog";
import { isWorkspacePinned } from "../workspacePins";
import { workspaceDisplayName } from "../workspaceTreeBadges";
import { copyTextFromUserGesture } from "../terminalClipboard";
import { ContextMenu as MenuAtPoint } from "./ui/ContextMenu";
import type { MenuItem } from "./ui/Menu";
import { ShareWorkspaceDialog } from "./ShareWorkspaceDialog";
import { useInstanceAdmin } from "../principal";

export interface ContextMenuState {
  x: number;
  y: number;
  workspace: Workspace;
}

/** The prompt or panel a menu item opened; `value` is its initial text. */
type Opened = {
  kind:
    | "new-worktree"
    | "rename-workspace"
    | "move"
    | "remove-worktree"
    | "close-workspace"
    | "open-worktree"
    | "lifecycle"
    | "share";
  workspaceId: string;
  value: string;
};

/** The workspace right-click / long-press menu and the dialogs it opens. */
export function ContextMenu({
  state,
  tree,
  pinnedWorkspaceKeys,
  onPinnedChange,
  onOpenEditor,
  onClose,
}: {
  state: ContextMenuState | null;
  tree: WorkspaceTreeModel;
  pinnedWorkspaceKeys: ReadonlySet<string>;
  onPinnedChange: (workspace: Workspace, pinned: boolean) => void;
  onOpenEditor?: (workspace: Workspace) => void;
  onClose: () => void;
}) {
  const workspaces = useStoreSelector((state) => state.workspaces);
  const activeConnectionId = useStoreSelector(
    (state) => state.activeConnectionId,
  );
  const connectionGeneration = useStoreSelector(
    (state) => state.connectionGeneration,
  );
  const nesting = useStoreSelector((state) => state.nesting === true);
  const panes = useStoreSelector(selectPanesWithoutActivity);
  const [opened, setOpened] = useState<Opened | null>(null);
  const close = () => setOpened(null);
  const openedId = (kind: Opened["kind"]) =>
    opened?.kind === kind ? opened.workspaceId : null;
  const closingPaneIds = panes
    .filter((pane) => pane.workspace_id === openedId("close-workspace"))
    .map((pane) => pane.pane_id);

  const movingId = openedId("move") ?? "";
  const holder = nesting ? tree.parentOf.get(movingId) : undefined;
  const currentPlace = holder
    ? { workspaceId: holder }
    : {
        group:
          workspaces.find((each) => each.workspace_id === movingId)?.group ??
          "",
      };

  // The menu keeps its last workspace while it animates closed.
  const shown = useRef(state);
  if (state) shown.current = state;
  const target = shown.current?.workspace;
  const w = target
    ? (workspaces.find((each) => each.workspace_id === target.workspace_id) ??
      target)
    : null;
  const isLinked = !!w?.worktree?.is_linked_worktree;
  // The bridge enforces roles; hide what this caller cannot do. Worktree
  // actions run Git on the host: instance admins only.
  const admin = useInstanceAdmin();
  const editor = workspaceCan(w, "edit");
  const owner = workspaceCan(w, "manage");

  const sections = (() => {
    if (!w) return [];
    const pinned = isWorkspacePinned(pinnedWorkspaceKeys, w);
    const parent =
      nesting && workspaces.find((each) => each.workspace_id === w.parent);
    const creationSource = worktreeCreationSource(workspaces, w);
    const open = (kind: Opened["kind"], value = w.label, id = w.workspace_id) =>
      setOpened({ kind, workspaceId: id, value });
    const copyCheckoutPath = () => {
      const path = w.worktree?.checkout_path;
      if (!path) return;
      void copyTextFromUserGesture(path).then(
        () =>
          store.notify({
            kind: "success",
            message: t("Checkout path copied"),
            detail: path,
            autoDismissMs: 5000,
          }),
        (error) =>
          store.notify({
            kind: "error",
            message: t("Failed to copy checkout path"),
            detail: error instanceof Error ? error.message : String(error),
          }),
      );
    };
    const worktreeItems: MenuItem[] = !admin
      ? []
      : [
          ...(creationSource
            ? [
                {
                  id: "new-worktree",
                  label: t("New worktree…"),
                  onAction: () =>
                    open(
                      "new-worktree",
                      luckyWorktreeBranchName(),
                      creationSource.workspace_id,
                    ),
                },
              ]
            : []),
          ...(w.worktree
            ? [
                {
                  id: "open-worktree",
                  label: t("Open worktree…"),
                  onAction: () => open("open-worktree"),
                },
                {
                  id: "lifecycle",
                  label: t("Worktree lifecycle…"),
                  onAction: () => open("lifecycle"),
                },
              ]
            : []),
        ];
    return [
      {
        title: t("Inspect"),
        items: [
          {
            id: "open-editor",
            label: t("Open Workspace Inspector"),
            onAction: () => onOpenEditor?.(w),
          },
        ],
      },
      {
        title: t("Organize"),
        items: [
          {
            id: "pin",
            label: pinned
              ? isLinked
                ? t("Unpin worktree")
                : t("Unpin workspace")
              : isLinked
                ? t("Pin worktree")
                : t("Pin workspace"),
            onAction: () => onPinnedChange(w, !pinned),
          },
          ...(admin && w.workspace_id !== STANDALONE_SPACE_ID
            ? [
                {
                  id: "move",
                  label: nesting ? t("Move to…") : t("Move to folder…"),
                  onAction: () => open("move"),
                },
                ...(parent
                  ? [
                      {
                        id: "move-out",
                        label: t("Move out of {name}", {
                          name: workspaceDisplayName(parent),
                        }),
                        onAction: () =>
                          store.arrangeWorkspaces(
                            dropInTree(
                              tree,
                              workspaces,
                              { workspaceId: w.workspace_id },
                              { workspaceId: parent.workspace_id },
                              "after",
                            ),
                          ),
                      },
                    ]
                  : []),
              ]
            : []),
          ...(owner
            ? [
                {
                  id: "share",
                  label: t("Share workspace…"),
                  onAction: () => open("share"),
                },
                {
                  id: "rename",
                  label: t("Rename workspace…"),
                  onAction: () => open("rename-workspace"),
                },
              ]
            : []),
          ...(w.worktree
            ? [
                {
                  id: "copy-checkout-path",
                  label: t("Copy checkout path"),
                  onAction: copyCheckoutPath,
                },
              ]
            : []),
        ],
      },
      { title: t("Worktrees"), items: worktreeItems },
      {
        title: t("Source control"),
        items: editor
          ? [
              {
                id: "git-pull",
                label: t("Pull from Git"),
                onAction: () => void store.gitPullWorkspace(w.workspace_id),
              },
            ]
          : [],
      },
      {
        title: t("Close"),
        danger: true,
        items: [
          ...(isLinked && admin
            ? [
                {
                  id: "remove-worktree",
                  label: t("Remove worktree"),
                  onAction: () => open("remove-worktree"),
                },
              ]
            : []),
          ...(owner
            ? [
                {
                  id: "close-workspace",
                  label: t("Close workspace"),
                  onAction: () => open("close-workspace"),
                },
              ]
            : []),
        ],
      },
    ].filter((section) => section.items.length > 0);
  })();

  return (
    <>
      <MenuAtPoint
        position={state ? { x: state.x, y: state.y } : null}
        onClose={onClose}
        items={sections}
        aria-label={t("Workspace")}
        header={
          w
            ? {
                title: workspaceDisplayName(w),
                subtitle: isLinked
                  ? t("Linked worktree")
                  : w.worktree
                    ? t("Git workspace")
                    : t("Workspace"),
              }
            : undefined
        }
      />
      <TextInputDialog
        open={opened?.kind === "new-worktree"}
        title={t("New Worktree")}
        label={t("Branch")}
        initialValue={opened?.value}
        placeholder={t("Branch name")}
        submitLabel={t("Create")}
        onClose={close}
        onSubmit={(branch) => {
          const value = branch.trim();
          if (!opened || !value) return;
          store.createWorktree(opened.workspaceId, value);
          close();
        }}
      />
      <TextInputDialog
        open={opened?.kind === "rename-workspace"}
        title={t("Rename Workspace")}
        label={t("Name")}
        initialValue={opened?.value}
        submitLabel={t("Rename")}
        onClose={close}
        onSubmit={(label) => {
          const value = label.trim();
          if (!opened || !value) return;
          if (value !== opened.value)
            store.renameWorkspace(opened.workspaceId, value);
          close();
        }}
      />
      <MoveToFolderDialog
        open={opened?.kind === "move"}
        name={opened?.value ?? ""}
        current={currentPlace}
        tree={tree}
        moving={{ workspaceId: movingId }}
        onClose={close}
        onSubmit={(to) => {
          if (!opened) return;
          store.arrangeWorkspaces(
            moveInto(tree, workspaces, { workspaceId: opened.workspaceId }, to),
          );
        }}
      />
      <ConfirmDialog
        open={opened?.kind === "remove-worktree"}
        title={t("Remove Worktree")}
        message={t('Remove worktree "{name}"?', { name: opened?.value ?? "" })}
        confirmLabel={t("Remove")}
        danger
        onClose={close}
        onConfirm={() => {
          if (opened) store.removeWorktree(opened.workspaceId, false);
        }}
      />
      <ConfirmDialog
        open={opened?.kind === "close-workspace"}
        title={t("Close Workspace")}
        message={t('Close workspace "{name}"?{warning}', {
          name: opened?.value ?? "",
          warning: terminalComposerCloseWarning(
            terminalComposerDraftPaneIds(
              activeConnectionId,
              connectionGeneration,
              closingPaneIds,
            ).length,
          ),
        })}
        confirmLabel={t("Close")}
        danger
        onClose={close}
        onConfirm={() => {
          if (!opened) return;
          clearTerminalComposerDrafts(
            activeConnectionId,
            connectionGeneration,
            closingPaneIds,
          );
          store.closeWorkspace(opened.workspaceId);
        }}
      />
      <ShareWorkspaceDialog
        open={opened?.kind === "share"}
        connectionId={activeConnectionId}
        workspaceId={openedId("share")}
        workspaceName={opened?.value ?? ""}
        onClose={close}
      />
      <WorktreeOpenDialog
        open={opened?.kind === "open-worktree"}
        workspaceId={openedId("open-worktree")}
        onClose={close}
      />
      <WorktreeLifecycleDialog
        open={opened?.kind === "lifecycle"}
        workspaceId={openedId("lifecycle")}
        onClose={close}
      />
    </>
  );
}
