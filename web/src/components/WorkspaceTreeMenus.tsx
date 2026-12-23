// The tree's tab and terminal menus, loaded with the first one opened.
import { useRef, useState } from "react";
import { agentStatusText } from "../agentOrder";
import { useWorkspaceCan, workspaceCan } from "../capabilities";
import { t } from "../i18n";
import { setPaneWatched, usePaneWatched } from "../paneWatch";
import { store, useStoreSelector } from "../store";
import { tabName, terminalTitle } from "../tabIdentity";
import type { Pane, Tab } from "../types";
import { paneHasAgent } from "./agentSession";
import { TextInputDialog } from "./ModalDialogs";
import { requestCloseTab } from "./TabBar";
import { ContextMenu } from "./ui/ContextMenu";
import type { SessionMenuState } from "./WorkspaceSessionRows";
import type { TabMenuState } from "./WorkspaceTabRows";

function RenameTabDialog({
  tab,
  onClose,
}: {
  tab: Tab | null;
  onClose: () => void;
}) {
  return (
    <TextInputDialog
      open={!!tab}
      title={t("Rename Tab")}
      label={t("Tab name")}
      initialValue={tab ? tabName(tab) : ""}
      submitLabel={t("Rename")}
      onClose={onClose}
      onSubmit={(value) => {
        const label = value.trim();
        if (tab && label && label !== tabName(tab))
          store.renameTab(tab.tab_id, label);
        onClose();
      }}
    />
  );
}

/** A tab row's right-click / long-press menu: go there, rename, close. */
export function TabContextMenu({
  state,
  onClose,
  onSelect,
}: {
  state: TabMenuState | null;
  onClose: () => void;
  onSelect: (tab: Tab) => void;
}) {
  const workspaces = useStoreSelector((snapshot) => snapshot.workspaces);
  const [renaming, setRenaming] = useState<Tab | null>(null);
  // The menu keeps its last tab while it animates closed.
  const shown = useRef<Tab | null>(null);
  if (state) shown.current = state.tab;
  const tab = shown.current;
  const workspace = workspaces.find(
    (candidate) => candidate.workspace_id === tab?.workspace_id,
  );
  const canEdit = workspaceCan(workspace, "edit");
  return (
    <>
      <ContextMenu
        position={state}
        onClose={onClose}
        aria-label={tab ? tabName(tab) : t("Tabs")}
        items={
          tab
            ? [
                {
                  id: "focus",
                  label: t("Focus tab"),
                  onAction: () => {
                    void store.focusTab(tab.tab_id);
                    onSelect(tab);
                  },
                },
                ...(canEdit
                  ? [
                      {
                        id: "rename",
                        label: t("Rename tab..."),
                        onAction: () => setRenaming(tab),
                      },
                      {
                        id: "close",
                        label: t("Close tab"),
                        danger: true,
                        onAction: () => requestCloseTab(tab.tab_id),
                      },
                    ]
                  : []),
              ]
            : []
        }
      />
      <RenameTabDialog tab={renaming} onClose={() => setRenaming(null)} />
    </>
  );
}

/** A session row's right-click / long-press menu. */
export function SessionContextMenu({
  state,
  onClose,
  onFocus,
  onOpenEditor,
  onClosePane,
}: {
  state: SessionMenuState | null;
  onClose: () => void;
  onFocus: (pane: Pane) => void;
  onOpenEditor?: (pane: Pane) => void;
  onClosePane: (pane: Pane) => void;
}) {
  // The last session keeps the menu's content while it animates closed.
  const last = useRef<SessionMenuState | null>(null);
  if (state) last.current = state;
  const pane = last.current?.pane;
  const tab = last.current?.tab;
  const [renaming, setRenaming] = useState<Pane | null>(null);
  const [renamingTab, setRenamingTab] = useState<Tab | null>(null);
  const canEdit = useWorkspaceCan(pane?.workspace_id, "edit");
  const connectionId = useStoreSelector((state) => state.activeConnectionId);
  const watched = usePaneWatched(connectionId, pane?.pane_id ?? "");
  if (!pane) return null;
  const agent = paneHasAgent(pane) ? pane.agent : undefined;

  return (
    <>
      <ContextMenu
        position={state ? { x: state.x, y: state.y } : null}
        onClose={onClose}
        aria-label={t("Terminal actions")}
        header={{
          title: terminalTitle(pane, tab),
          subtitle: agent
            ? [agent, agentStatusText(pane.agent_status)].join(" · ")
            : (pane.foreground_cwd ?? pane.cwd ?? ""),
        }}
        items={[
          {
            title: t("Open"),
            items: [
              {
                id: "open-terminal",
                label: t("Open terminal"),
                onAction: () => onFocus(pane),
              },
              {
                id: "open-editor",
                label: t("Open Workspace Inspector"),
                onAction: () => onOpenEditor?.(pane),
              },
            ],
          },
          {
            title: t("Notifications"),
            items: [
              {
                id: "watch-pane",
                label: watched
                  ? t("Stop watching")
                  : t("Watch: chime when it finishes"),
                onAction: () =>
                  setPaneWatched(connectionId, pane.pane_id, !watched),
              },
            ],
          },
          ...(canEdit
            ? [
                {
                  title: t("Terminal"),
                  items: [
                    {
                      id: "rename-pane",
                      label: t("Rename terminal..."),
                      onAction: () => setRenaming(pane),
                    },
                    ...(tab
                      ? [
                          {
                            id: "rename-tab",
                            label: t("Rename tab..."),
                            onAction: () => setRenamingTab(tab),
                          },
                        ]
                      : []),
                    {
                      id: "close-pane",
                      label: t("Close terminal"),
                      danger: true,
                      onAction: () => onClosePane(pane),
                    },
                  ],
                },
              ]
            : []),
        ]}
      />
      <RenameTabDialog tab={renamingTab} onClose={() => setRenamingTab(null)} />
      <TextInputDialog
        open={!!renaming}
        title={t("Rename Terminal")}
        label={t("Terminal name")}
        initialValue={renaming?.label ?? ""}
        placeholder={renaming ? terminalTitle(renaming) : ""}
        submitLabel={t("Rename")}
        onClose={() => setRenaming(null)}
        onSubmit={(value) => {
          // An empty name hands the row back to the program's own title.
          const label = value.trim() || null;
          if (renaming && label !== (renaming.label?.trim() || null))
            void store.renamePane(renaming.pane_id, label);
          setRenaming(null);
        }}
      />
    </>
  );
}
