import { useState } from "react";
import {
  groupName,
  parentGroup,
  workspaceGroupPath,
} from "../../../shared/workspaceGroup";
import { t } from "../i18n";
import { store, useStoreSelector } from "../store";
import { moveInto, moveToGroup } from "../workspaceGroupEdits";
import type { WorkspaceTreeModel } from "../workspaceGroups";
import { TextInputDialog } from "./ModalDialogs";
import { MoveToFolderDialog } from "./MoveToFolderDialog";
import { ContextMenu } from "./ui/ContextMenu";

export type GroupMenuState = { path: string; x: number; y: number };

/** A folder's menu. Every change keeps its workspaces open. */
export function WorkspaceGroupMenu({
  state,
  onClose,
  onCreate,
  tree,
}: {
  state: GroupMenuState | null;
  onClose: () => void;
  onCreate: (path: string) => void;
  tree: WorkspaceTreeModel;
}) {
  const workspaces = useStoreSelector((state) => state.workspaces);
  const [shown, setShown] = useState(state);
  if (state && state !== shown) setShown(state);
  const [prompt, setPrompt] = useState<"rename" | "move" | null>(null);
  const path = shown?.path ?? "";
  const parent = parentGroup(path);
  // The parent's path dissolves the folder into it.
  const move = (to: string) =>
    store.arrangeWorkspaces(moveToGroup(tree, { group: path }, to));
  const under = (folder: string, name: string) =>
    folder ? `${folder}/${name}` : name;
  return (
    <>
      <ContextMenu
        position={state ? { x: state.x, y: state.y } : null}
        onClose={onClose}
        aria-label={t("Folder")}
        header={{ title: groupName(path), subtitle: t("Folder") }}
        items={[
          {
            items: [
              {
                id: "new-workspace",
                label: t("New workspace…"),
                onAction: () => onCreate(path),
              },
              {
                id: "rename",
                label: t("Rename folder…"),
                onAction: () => setPrompt("rename"),
              },
              {
                id: "move",
                label: t("Move to folder…"),
                onAction: () => setPrompt("move"),
              },
              {
                id: "dissolve",
                label: t("Remove folder, keep workspaces"),
                onAction: () => move(parent),
              },
            ],
          },
        ]}
      />
      <TextInputDialog
        open={prompt === "rename"}
        title={t("Rename Folder")}
        label={t("Name")}
        initialValue={groupName(path)}
        submitLabel={t("Rename")}
        onClose={() => setPrompt(null)}
        onSubmit={(value) => {
          const name = workspaceGroupPath(value);
          if (!name) return;
          move(under(parent, name));
          setPrompt(null);
        }}
      />
      <MoveToFolderDialog
        open={prompt === "move"}
        name={groupName(path)}
        current={{ group: parent }}
        tree={tree}
        moving={{ group: path }}
        onClose={() => setPrompt(null)}
        onSubmit={(to) =>
          store.arrangeWorkspaces(
            moveInto(tree, workspaces, { group: path }, to),
          )
        }
      />
    </>
  );
}
