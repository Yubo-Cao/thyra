import { Folder, FolderRoot, SquareTerminal } from "lucide-react";
import { useState } from "react";
import { workspaceGroupPath } from "../../../shared/workspaceGroup";
import { t } from "../i18n";
import { useStoreSelector } from "../store";
import { groupContains, moveChoices } from "../workspaceGroupEdits";
import {
  type TreeItemRef,
  treeItemKey,
  type WorkspaceTreeModel,
} from "../workspaceGroups";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { TextField } from "./ui/TextField";
import { TREE_DEPTH_INDENT, treeInset } from "./treeIndent";

/**
 * Pick a folder, or type a new one: "/" nests it. A workspace can also go
 * inside another one where the server allows it.
 */
export function MoveToFolderDialog({
  open,
  name,
  current,
  tree,
  moving,
  onSubmit,
  onClose,
}: {
  open: boolean;
  /** What is moving, for the title. */
  name: string;
  /** The folder or workspace it is in now. */
  current: TreeItemRef;
  tree: WorkspaceTreeModel;
  /** Cannot go inside itself. */
  moving: TreeItemRef;
  onSubmit: (to: TreeItemRef) => void;
  onClose: () => void;
}) {
  const workspaces = useStoreSelector((state) => state.workspaces);
  const nesting = useStoreSelector((state) => state.nesting === true);
  const [value, setValue] = useState("");
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setValue("");
  }
  const choose = (to: TreeItemRef) => {
    onSubmit(to);
    onClose();
  };
  const typed = workspaceGroupPath(value);
  const inside =
    "group" in moving && !!typed && groupContains(moving.group, typed);
  const choices = [
    { to: { group: "" }, name: t("Top level"), depth: 0 },
    ...moveChoices(tree, workspaces, moving, nesting),
  ];
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('Move "{name}"', { name })}
      size="sm"
      bodyClassName="ui-dialog-stack"
      onSubmit={() => {
        if (typed && !inside) choose({ group: typed });
      }}
      footer={
        <>
          <Button size="md" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button
            size="md"
            variant="primary"
            type="submit"
            disabled={!typed || inside}
          >
            {t("Move")}
          </Button>
        </>
      }
    >
      <div className="folder-choices">
        {choices.map(({ to, name, depth }) => (
          <Button
            key={treeItemKey(to)}
            variant="ghost"
            size="md"
            className="folder-choice"
            disabled={treeItemKey(to) === treeItemKey(current)}
            style={{
              paddingLeft: treeInset(8 + depth * TREE_DEPTH_INDENT),
            }}
            onClick={() => choose(to)}
          >
            {"workspaceId" in to ? (
              <SquareTerminal size={14} />
            ) : to.group ? (
              <Folder size={14} />
            ) : (
              <FolderRoot size={14} />
            )}
            {name}
          </Button>
        ))}
      </div>
      <TextField
        label={t("New folder")}
        fullWidth
        value={value}
        onValueChange={setValue}
        placeholder={t("Research/Simulations")}
        error={inside ? t("A folder cannot move into itself.") : undefined}
      />
    </Dialog>
  );
}
