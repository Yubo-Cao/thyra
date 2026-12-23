import { hoverTerminal } from "../terminalHover";
import { workspaceCan } from "../capabilities";
import { t } from "../i18n";
import { agentStatusText, selectPanesWithoutActivity } from "../agentOrder";
import { shortcutTitle, useShortcutPreferences } from "../shortcutPreferences";
import { store, useStoreSelector, useEndpointCreationReason } from "../store";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useLongPress } from "./useLongPress";
import { createPortal } from "react-dom";
import { PanelRight, Plus, X } from "lucide-react";
import type { Tab } from "../types";
import { setPaneToolbarSlot } from "../paneToolbarSlot";
import { AgentStatusIcon } from "./AgentStatusIcon";
import { ConfirmDialog } from "./ModalDialogs";
import { PanePresence } from "./PanePresence";
import {
  clearTerminalComposerDrafts,
  terminalComposerCloseWarning,
  terminalComposerDraftPaneIds,
} from "../terminalComposer";
import { summarizeTabAgents } from "./agentSession";
import { tabName, terminalTitle } from "../tabIdentity";
import { Button } from "./ui/Button";
import { ContextMenu } from "./ui/ContextMenu";
import { InlineTextInput } from "./ui/InlineTextInput";
import { IconButton } from "./ui/IconButton";
import "./TabBar.css";
import { useShallow } from "zustand/react/shallow";

const REQUEST_CLOSE_TAB_EVENT = "thyra:request-close-tab";
const REQUEST_CLOSE_PANE_EVENT = "thyra:request-close-pane";

/** Double clicks on a tab's own controls do not rename it. */
function isTabControl(target: EventTarget | null) {
  return target instanceof Element && !!target.closest("button, input");
}

interface TabMenuState {
  tab: Tab;
  x: number;
  y: number;
}

export { tabName } from "../tabIdentity";

/**
 * Routes non-TabBar close controls through the same confirmation dialog used
 * by the tab strip, so keyboard shortcuts cannot bypass destructive-action UX.
 */
export function requestCloseTab(tabId: string) {
  window.dispatchEvent(
    new CustomEvent(REQUEST_CLOSE_TAB_EVENT, { detail: { tabId } }),
  );
}

/** Routes split shortcuts through confirmation even when terminals are hidden. */
export function requestClosePane(paneId: string) {
  window.dispatchEvent(
    new CustomEvent(REQUEST_CLOSE_PANE_EVENT, { detail: { paneId } }),
  );
}

/**
 * The desktop page's one top row: `leading` (the sidebar toggle), the focused
 * workspace's tabs with create (+) and close (x) controls, the active pane's
 * toolbar slot (see paneToolbarSlot), then `trailing` (the app actions) and
 * the Workspace Inspector toggle. It stays with its global buttons while no
 * workspace is focused. The phone layout shows only the tabs, and only when
 * there is a real tab choice, to save vertical terminal space.
 */
export function TabBar({
  mobile = false,
  resourceKey,
  inspectorOpen = false,
  onToggleInspector,
  leading,
  trailing,
}: {
  mobile?: boolean;
  /** Remounts the tabs (their menus and edits) when the connection changes. */
  resourceKey?: string;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  useShortcutPreferences();
  const focusedWs = useStoreSelector((state) =>
    state.workspaces.find((workspace) => workspace.focused),
  );
  if (mobile) return <TabStrip key={resourceKey} mobile />;
  const gitStatus = focusedWs?.worktree?.git_status;
  const changedCount = gitStatus
    ? gitStatus.staged +
      gitStatus.unstaged +
      gitStatus.untracked +
      gitStatus.conflicted
    : 0;
  const inspectorLabel = inspectorOpen
    ? t("Close Workspace Inspector")
    : t("Open Workspace Inspector");
  return (
    <div className="tabbar">
      {leading}
      <TabStrip key={resourceKey} />
      <div className="tabbar-pane" ref={setPaneToolbarSlot} />
      <div className="tabbar-actions">{trailing}</div>
      <div className="tabbar-utilities">
        {focusedWs ? (
          <Button
            className="tabbar-inspector"
            icon={changedCount === 0}
            aria-label={inspectorLabel}
            aria-expanded={inspectorOpen}
            data-tooltip={shortcutTitle(inspectorLabel, "inspector.toggle")}
            onClick={onToggleInspector}
          >
            <PanelRight size={15} aria-hidden="true" />
            {changedCount > 0 ? (
              <span className="tabbar-change-count">{changedCount}</span>
            ) : null}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The focused workspace's tabs, with the confirmation dialogs they open. */
function TabStrip({ mobile = false }: { mobile?: boolean }) {
  useShortcutPreferences();
  const s = useStoreSelector(
    useShallow((state) => ({
      activeConnectionId: state.activeConnectionId,
      connectionGeneration: state.connectionGeneration,
      panes: selectPanesWithoutActivity(state),
      tabs: state.tabs,
      workspaces: state.workspaces,
    })),
  );
  const [pendingCloseTabId, setPendingCloseTabId] = useState<string | null>(
    null,
  );
  const [pendingClosePaneId, setPendingClosePaneId] = useState<string | null>(
    null,
  );
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [menu, setMenu] = useState<TabMenuState | null>(null);
  const focusedWs = s.workspaces.find((w) => w.focused);
  const createReason = useEndpointCreationReason(
    "tab.create",
    focusedWs?.workspace_id,
  );
  const tabs = s.tabs
    .filter((tab) => tab.workspace_id === focusedWs?.workspace_id)
    .sort((a, b) => a.number - b.number);
  const pendingCloseTab = s.tabs.find(
    (tab) => tab.tab_id === pendingCloseTabId,
  );
  const pendingCloseTabName = tabName(pendingCloseTab);
  const pendingCloseTabPaneIds = s.panes
    .filter((pane) => pane.tab_id === pendingCloseTabId)
    .map((pane) => pane.pane_id);
  const pendingCloseDraftWarning = terminalComposerCloseWarning(
    terminalComposerDraftPaneIds(
      s.activeConnectionId,
      s.connectionGeneration,
      pendingCloseTabPaneIds,
    ).length,
  );
  const pendingClosePane = s.panes.find(
    (pane) => pane.pane_id === pendingClosePaneId,
  );
  const pendingClosePaneDraftWarning = terminalComposerCloseWarning(
    terminalComposerDraftPaneIds(
      s.activeConnectionId,
      s.connectionGeneration,
      pendingClosePane ? [pendingClosePane.pane_id] : [],
    ).length,
  );
  const showTabStrip = !!focusedWs && (!mobile || tabs.length > 1);

  useEffect(() => {
    const onRequestClose = (event: Event) => {
      const tabId = (event as CustomEvent<{ tabId?: unknown }>).detail?.tabId;
      if (typeof tabId === "string" && tabId) setPendingCloseTabId(tabId);
    };
    const onRequestClosePane = (event: Event) => {
      const paneId = (event as CustomEvent<{ paneId?: unknown }>).detail
        ?.paneId;
      if (typeof paneId === "string" && paneId) setPendingClosePaneId(paneId);
    };
    window.addEventListener(REQUEST_CLOSE_TAB_EVENT, onRequestClose);
    window.addEventListener(REQUEST_CLOSE_PANE_EVENT, onRequestClosePane);
    return () => {
      window.removeEventListener(REQUEST_CLOSE_TAB_EVENT, onRequestClose);
      window.removeEventListener(REQUEST_CLOSE_PANE_EVENT, onRequestClosePane);
    };
  }, []);

  // A crowded strip scrolls its focused tab into view (by hand: scrolling
  // an element into view would also scroll the clipped app shell).
  const stripRef = useRef<HTMLDivElement | null>(null);
  const activeTabId = tabs.find((tab) => tab.focused)?.tab_id;
  useLayoutEffect(() => {
    void activeTabId;
    const strip = stripRef.current;
    const tab = strip?.querySelector<HTMLElement>(".tabbar-tab.is-active");
    if (!strip || !tab) return;
    const bounds = strip.getBoundingClientRect();
    const box = tab.getBoundingClientRect();
    if (box.left < bounds.left) strip.scrollLeft -= bounds.left - box.left;
    else if (box.right > bounds.right)
      strip.scrollLeft += box.right - bounds.right;
  }, [activeTabId]);

  // The menu keeps its last tab while it animates closed.
  const shownMenu = useRef(menu);
  if (menu) shownMenu.current = menu;
  const menuTab = shownMenu.current?.tab;

  // The row keeps its place and its global buttons while no workspace is
  // focused (first load, empty server); the tabs fill in when they arrive.
  if (!focusedWs) return mobile ? null : <div className="tabbar-tabs" />;

  const overlays = (
    <>
      <ContextMenu
        position={menu}
        onClose={() => setMenu(null)}
        aria-label={menuTab ? tabName(menuTab) : t("Tabs")}
        items={
          menuTab
            ? [
                {
                  id: "focus",
                  label: t("Focus tab"),
                  onAction: () => store.focusTab(menuTab.tab_id),
                },
                // Without `edit` (viewers, share-link guests) only look.
                ...(!workspaceCan(focusedWs, "edit")
                  ? []
                  : [
                      {
                        id: "rename",
                        label: t("Rename tab..."),
                        onAction: () => setEditingTabId(menuTab.tab_id),
                      },
                      {
                        id: "create",
                        label: t("Create tab"),
                        description: createReason ?? undefined,
                        disabled: !!createReason,
                        onAction: () => store.createTab(focusedWs.workspace_id),
                      },
                      {
                        id: "close",
                        label: t("Close tab"),
                        danger: true,
                        onAction: () => setPendingCloseTabId(menuTab.tab_id),
                      },
                    ]),
              ]
            : []
        }
      />
      <ConfirmDialog
        open={!!pendingCloseTabId}
        title={t("Close Tab")}
        message={`${
          pendingCloseTabName
            ? t("Close {name}?", { name: `"${pendingCloseTabName}"` })
            : t("Close this tab?")
        }${pendingCloseDraftWarning}`}
        confirmLabel={t("Close")}
        danger
        onClose={() => setPendingCloseTabId(null)}
        onConfirm={() => {
          if (pendingCloseTabId) {
            clearTerminalComposerDrafts(
              s.activeConnectionId,
              s.connectionGeneration,
              pendingCloseTabPaneIds,
            );
            store.closeTab(pendingCloseTabId);
          }
        }}
      />
      <ConfirmDialog
        open={!!pendingClosePane}
        title={t("Close Terminal")}
        message={t('Close "{name}"?{warning}', {
          name: pendingClosePane ? terminalTitle(pendingClosePane) : "",
          warning: pendingClosePaneDraftWarning,
        })}
        confirmLabel={t("Close")}
        danger
        onClose={() => setPendingClosePaneId(null)}
        onConfirm={() => {
          if (!pendingClosePane) return;
          clearTerminalComposerDrafts(
            s.activeConnectionId,
            s.connectionGeneration,
            [pendingClosePane.pane_id],
          );
          store.closePane(pendingClosePane.pane_id);
        }}
      />
    </>
  );

  return (
    <>
      {showTabStrip ? (
        <div
          ref={stripRef}
          className={mobile ? "tabbar" : "tabbar-tabs"}
          // A mouse wheel scrolls a crowded strip sideways.
          onWheel={(event) => {
            if (Math.abs(event.deltaY) > Math.abs(event.deltaX))
              event.currentTarget.scrollLeft += event.deltaY;
          }}
        >
          {tabs.map((tab) => {
            const name = tabName(tab);
            const agentSummary = summarizeTabAgents(s.panes, tab.tab_id);
            return (
              <div
                key={tab.tab_id}
                className={`tabbar-tab ${tab.focused ? "is-active" : ""}`}
                onPointerEnter={(event) =>
                  hoverTerminal(event, { tabId: tab.tab_id })
                }
                onClick={() => {
                  store.focusTab(tab.tab_id);
                }}
                onDoubleClick={(e) => {
                  if (!workspaceCan(focusedWs, "edit")) return;
                  if (isTabControl(e.target)) return;
                  setEditingTabId(tab.tab_id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMenu({ tab, x: e.clientX, y: e.clientY });
                }}
                title={tab.tab_id}
              >
                {agentSummary ? (
                  <span
                    className="tabbar-agent-marker"
                    title={`${agentSummary.primaryAgent} · ${agentStatusText(agentSummary.status)}${
                      agentSummary.additionalAgents > 0
                        ? ` · ${
                            agentSummary.additionalAgents === 1
                              ? t("{count} more agent", {
                                  count: agentSummary.additionalAgents,
                                })
                              : t("{count} more agents", {
                                  count: agentSummary.additionalAgents,
                                })
                          }`
                        : ""
                    }`}
                    aria-label={t("{agent}, status {status}", {
                      agent: agentSummary.primaryAgent,
                      status: agentSummary.status,
                    })}
                  >
                    <AgentStatusIcon
                      agent={agentSummary.primaryAgent}
                      status={agentSummary.status}
                    />
                    {agentSummary.additionalAgents > 0 ? (
                      <span className="tabbar-agent-more">
                        +{agentSummary.additionalAgents}
                      </span>
                    ) : null}
                  </span>
                ) : null}
                <TabLongPressTarget
                  tab={tab}
                  onOpenMenu={(x, y) => setMenu({ tab, x, y })}
                >
                  {editingTabId === tab.tab_id ? (
                    <InlineTextInput
                      className="tabbar-name"
                      initialValue={name}
                      ariaLabel={t("Rename tab")}
                      onCancel={() => setEditingTabId(null)}
                      onCommit={(value) => {
                        setEditingTabId(null);
                        const label = value.trim();
                        if (label && label !== name) {
                          store.renameTab(tab.tab_id, label);
                        }
                      }}
                    />
                  ) : (
                    <span className="tabbar-name">{name}</span>
                  )}
                </TabLongPressTarget>
                <PanePresence
                  paneIds={s.panes
                    .filter((pane) => pane.tab_id === tab.tab_id)
                    .map((pane) => pane.pane_id)}
                />
                <IconButton
                  className="tabbar-close"
                  tone="danger"
                  label={t("Close tab")}
                  icon={<X size={13} strokeWidth={2.2} aria-hidden="true" />}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPendingCloseTabId(tab.tab_id);
                  }}
                />
              </div>
            );
          })}
          <IconButton
            className="tabbar-add"
            label={t("New tab")}
            tooltip={createReason ?? shortcutTitle(t("New tab"), "tab.create")}
            icon={<Plus size={16} aria-hidden="true" />}
            onClick={() => {
              store.createTab(focusedWs.workspace_id);
            }}
            disabled={!!createReason}
          />
        </div>
      ) : null}
      {createPortal(overlays, document.body)}
    </>
  );
}

function TabLongPressTarget({
  tab,
  children,
  onOpenMenu,
}: {
  tab: Tab;
  children: React.ReactNode;
  onOpenMenu: (x: number, y: number) => void;
}) {
  const longPress = useLongPress(onOpenMenu);
  return (
    <span
      className="tabbar-name-hit"
      onClick={longPress.consumeClick}
      {...longPress.handlers}
      title={tab.tab_id}
    >
      {children}
    </span>
  );
}
