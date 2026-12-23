import { Folder, FolderRoot } from "lucide-react";
import { useState } from "react";
import { groupName, workspaceGroupPath } from "../../../shared/workspaceGroup";
import { t } from "../i18n";
import { useStoreSelector } from "../store";
import { groupContains, workspaceGroupPaths } from "../workspaceGroupEdits";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { TextField } from "./ui/TextField";
import { TREE_DEPTH_INDENT, treeInset } from "./treeIndent";

/** Pick a folder, or type a new one: "/" nests it. */
export function MoveToFolderDialog({
  open,
  name,
  current,
  moving,
  onSubmit,
  onClose,
}: {
  open: boolean;
  /** What is moving, for the title. */
  name: string;
  /** The folder it is in now. */
  current: string;
  /** The path of a moving folder, which cannot go inside itself. */
  moving?: string;
  onSubmit: (folder: string) => void;
  onClose: () => void;
}) {
  const workspaces = useStoreSelector((state) => state.workspaces);
  const [value, setValue] = useState("");
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setValue("");
  }
  const choose = (folder: string) => {
    onSubmit(folder);
    onClose();
  };
  const typed = workspaceGroupPath(value);
  const inside = !!moving && !!typed && groupContains(moving, typed);
  const choices = ["", ...workspaceGroupPaths(workspaces)].filter(
    (path) => !moving || !path || !groupContains(moving, path),
  );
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
        if (typed && !inside) choose(typed);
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
        {choices.map((path) => (
          <Button
            key={path}
            variant="ghost"
            size="md"
            className="folder-choice"
            disabled={path === current}
            style={{
              paddingLeft: treeInset(
                8 + (path ? path.split("/").length : 0) * TREE_DEPTH_INDENT,
              ),
            }}
            onClick={() => choose(path)}
          >
            {path ? <Folder size={14} /> : <FolderRoot size={14} />}
            {path ? groupName(path) : t("Top level")}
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
