// Import order sets the order of component CSS in the bundle (AgentIcon,
// command menu, connection switcher, tabs, workspace tree, then the layout
// sheets); keep it when adding imports.
import { useLayoutPreferences } from "./layoutPreferences";
import { shortcutTitle, useShortcutPreferences } from "./shortcutPreferences";
import { t } from "./i18n";
import { Minimize2 } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useState } from "react";
import { PaneJumpOverlay, usePaneJump } from "./app/paneJump";
import { useStartupSettled } from "./startupGate";
import { Button } from "./components/ui/Button";
import { AppActions, SidebarBrand, SidebarToggle, TopBar } from "./app/TopBar";
import { TabBar, tabName } from "./components/TabBar";
import { WorkspaceTree } from "./components/WorkspaceTree";
import {
  Latched,
  LazyBoundary,
  LazyPendingStatus,
} from "./components/LazyBoundary";
import { bridge } from "./api";
import { taskPushEndpoint } from "./taskPush";
import { activePaneIdForSnapshot } from "./paneJump";
import { selectPanesWithoutActivity } from "./agentOrder";
import { useAgentPaneView } from "./agentSessions";
import { type TaskNotificationTarget, store, useStoreSelector } from "./store";
import {
  connectionClientScopeKey,
  useConnectionClient,
} from "./useConnectionClient";
import { useAppearance } from "./app/useAppearance";
import { UI_SCALE_DEFAULT, UI_SCALE_STEP, clampUiScale } from "./appearance";
import { useDocumentTitle } from "./app/useDocumentTitle";
import { useAppShortcuts } from "./app/useAppShortcuts";
import { useWorkspaceInspector } from "./app/useWorkspaceInspector";
import {
  openAgentBrowser,
  useAgentBrowserAvailable,
  useAgentBrowserOpen,
} from "./agentBrowser";
import {
  agentBrowserPanel,
  mobileTabSheet,
  projectLauncherPanel,
  StartupLayers,
  useIdlePrefetch,
} from "./app/lazySurfaces";
import { NoticeHost, useTaskNotificationActivation } from "./app/notices";
import { TerminalPaneLayout } from "./app/TerminalPaneLayout";
import {
  MobileTerminalControls,
  MobileViewNav,
  useMobileControls,
} from "./app/MobileControls";
import { MAX_SIDEBAR, MIN_SIDEBAR, SIDEBAR_ID } from "./app/shellLayout";
import { useShellLayout } from "./app/useShellLayout";
import {
  useVisualViewportCssVars,
  ViewportDebugOverlay,
  viewportDebugEnabled,
} from "./app/viewport";
import { WorkspaceStage } from "./app/WorkspaceStage";
import "./styles/layout/app.css";
import "./styles/layout/topbar.css";
import "./styles/layout/sidebar.css";
import "./styles/layout/mobile-nav.css";
import { useShallow } from "zustand/react/shallow";

const MobileTabSheet = mobileTabSheet.Component;
const LazyProjectLauncher = projectLauncherPanel.Component;
const LazyAgentBrowser = agentBrowserPanel.Component;

export default function App() {
  useShortcutPreferences();
  const s = useStoreSelector(
    useShallow((state) => ({
      activeConnectionId: state.activeConnectionId,
      connectionGeneration: state.connectionGeneration,
      layout: state.layout,
      // Nothing here reads activity timestamps; see selectPanesWithoutActivity.
      panes: selectPanesWithoutActivity(state),
      refreshed: state.lastRefresh > 0,
      recentPaneIds: state.recentPaneIds,
      selectedPaneId: state.selectedPaneId,
      status: state.status,
      push: state.taskNotificationTransport === "push",
      tabs: state.tabs,
      workspaces: state.workspaces,
    })),
  );
  const connectionClient = useConnectionClient();
  const { mobile } = useLayoutPreferences();
  // Startup work the terminal and switchers do not need waits for this.
  const startupReady = useStartupSettled();
  const resourceUiKey = connectionClientScopeKey(
    connectionClient,
    "resource-ui",
  );
  const { configuration, terminalTheme } = useAppearance(
    connectionClient,
    s.status === "connected",
  );
  useVisualViewportCssVars();
  const shell = useShellLayout(mobile);
  const { mobileView, setMobileView, zenMode, applyZenMode } = shell;
  const [projectLauncherOpen, setProjectLauncherOpen] = useState(false);
  const agentBrowserOpen = useAgentBrowserOpen() !== null;
  const agentBrowserAvailable = useAgentBrowserAvailable(s.activeConnectionId);
  const focusedWorkspace = s.workspaces.find((w) => w.focused);
  const activePaneId = activePaneIdForSnapshot(s);
  useEffect(() => {
    if (!s.push || s.status !== "connected") return;
    let disposed = false;
    let endpoint: string | null = null;
    const update = () => {
      if (!endpoint) return;
      const viewing =
        document.visibilityState === "visible" && document.hasFocus();
      void bridge
        .call("bridge.notifications_view", {
          endpoint,
          ...(viewing && activePaneId
            ? { connection_id: s.activeConnectionId, pane_id: activePaneId }
            : {}),
        })
        .catch(() => {});
    };
    void taskPushEndpoint().then((value) => {
      if (!disposed) {
        endpoint = value;
        update();
      }
    });
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, [activePaneId, s.activeConnectionId, s.status, s.push]);
  const activePane = activePaneId
    ? s.panes.find((pane) => pane.pane_id === activePaneId)
    : undefined;
  const activeTab = s.tabs.find(
    (tab) =>
      tab.workspace_id === focusedWorkspace?.workspace_id &&
      tab.tab_id === (s.layout?.tab_id ?? focusedWorkspace?.active_tab_id),
  );
  useDocumentTitle(
    activePane?.label?.trim() ||
      activePane?.terminal_title_stripped?.trim() ||
      tabName(activeTab) ||
      focusedWorkspace?.label ||
      "",
  );
  // The agent view has its own composer: no terminal composer over it.
  const agentViewShown =
    useAgentPaneView(s.activeConnectionId, activePaneId) === "agent";
  const mobileControls = useMobileControls(
    mobile,
    mobileView,
    focusedWorkspace,
    s.activeConnectionId,
    s.connectionGeneration,
    agentViewShown ? undefined : activePane,
  );
  const inspector = useWorkspaceInspector({
    s,
    connectionClient,
    resourceUiKey,
    mobile,
    setMobileView,
  });
  const { activateTerminalSurface, stateRef: inspectorStateRef } = inspector;
  const showSessionUnlessInspecting = useCallback(() => {
    if (!inspectorStateRef.current?.open) setMobileView("session");
  }, [inspectorStateRef, setMobileView]);
  const paneJump = usePaneJump(
    s,
    activePaneId,
    resourceUiKey,
    showSessionUnlessInspecting,
  );
  const openNotificationTarget = useCallback(
    (target: TaskNotificationTarget) => {
      if (!inspectorStateRef.current?.open) activateTerminalSurface();
      void store.focusTaskNotificationTarget(target);
      if (target.view === "browser") openAgentBrowser(target);
    },
    [activateTerminalSurface, inspectorStateRef],
  );
  useTaskNotificationActivation(openNotificationTarget);
  useIdlePrefetch(startupReady, mobile);
  const { uiScale, onUiScaleChange } = configuration;
  const stepUiScale = useCallback(
    (step: -1 | 0 | 1) => {
      const next =
        step === 0
          ? UI_SCALE_DEFAULT
          : clampUiScale(uiScale + step * UI_SCALE_STEP);
      if (next !== uiScale) onUiScaleChange(next);
      store.notify({
        kind: "info",
        message: t("Text size {scale}%", { scale: next }),
        autoDismissMs: 1200,
      });
    },
    [uiScale, onUiScaleChange],
  );
  useAppShortcuts({
    stepUiScale,
    mobile,
    paneJump,
    inspector,
    openWorkspaces: shell.openWorkspaces,
    toggleZenMode: shell.toggleZenMode,
    toggleSidebar: shell.toggleSidebar,
  });

  const appActions = {
    mobile,
    sidebarHidden: shell.sidebarHidden,
    onToggleSidebar: shell.toggleSidebar,
    onSearchPanes: s.panes.length ? paneJump.openSearch : undefined,
    resourceUiKey,
    startupReady,
    configuration,
    zenMode,
    onZenModeChange: applyZenMode,
    inspector,
    onOpenProjectLauncher: () => setProjectLauncherOpen(true),
  };

  return (
    <div
      className={`app ${shell.sidebarHidden && !mobile ? "sidebar-hidden" : ""} ${
        zenMode && !mobile ? "zen" : ""
      } ${mobileControls.collapsed ? "mobile-controls-collapsed" : ""} ${
        mobileControls.readOnly ? "read-only" : ""
      }`}
    >
      {/* The desktop's app actions end its tab row instead. */}
      {mobile ? (
        <TopBar {...appActions} hidden={mobileView !== "workspaces"} />
      ) : null}
      {zenMode && !mobile ? (
        <Button
          className="zen-island"
          data-tooltip={shortcutTitle(t("Exit Zen mode"), "zen.toggle")}
          aria-label={shortcutTitle(t("Exit Zen mode"), "zen.toggle")}
          onClick={() => applyZenMode(false)}
        >
          <Minimize2 size={13} aria-hidden="true" />
          <span>{t("Exit Zen")}</span>
        </Button>
      ) : null}
      <MobileViewNav
        mobileView={mobileView}
        collapsed={mobileControls.collapsed}
        drag={mobileControls.drag}
        inspector={inspector}
      />
      {projectLauncherOpen ? (
        <LazyBoundary fallback={<LazyPendingStatus />}>
          <LazyProjectLauncher
            onClose={() => setProjectLauncherOpen(false)}
            onLaunched={activateTerminalSurface}
          />
        </LazyBoundary>
      ) : null}
      <Latched open={agentBrowserOpen}>
        <LazyAgentBrowser />
      </Latched>
      <Latched open={mobile && mobileControls.tabSheetOpen}>
        <MobileTabSheet
          open={mobile && mobileControls.tabSheetOpen}
          onClose={() => mobileControls.setTabSheetOpen(false)}
          onShowSession={activateTerminalSurface}
        />
      </Latched>
      <MobileTerminalControls
        controls={mobileControls}
        mobileView={mobileView}
        tabCount={
          focusedWorkspace
            ? s.tabs.filter(
                (tab) => tab.workspace_id === focusedWorkspace.workspace_id,
              ).length
            : 0
        }
        hasWorkspace={!!focusedWorkspace}
        onShowSession={activateTerminalSurface}
        onOpenWorkspaces={shell.openWorkspaces}
        onOpenProjectLauncher={() => setProjectLauncherOpen(true)}
        onOpenAgentBrowser={
          agentBrowserAvailable
            ? () =>
                // An agent pane opens its own tabs; otherwise the whole browser.
                openAgentBrowser(
                  activePane?.agent
                    ? {
                        connectionId: s.activeConnectionId,
                        workspaceId: activePane.workspace_id,
                        paneId: activePane.pane_id,
                      }
                    : { connectionId: s.activeConnectionId },
                )
            : undefined
        }
      />
      <NoticeHost onOpenTarget={openNotificationTarget} />
      <div
        ref={shell.bodyRef}
        className={`body mobile-view-${mobileView}`}
        style={
          {
            "--sidebar-width": `${shell.sidebarWidth}px`,
          } as CSSProperties
        }
      >
        <div id={SIDEBAR_ID} ref={shell.sidebarRef} className="sidebar">
          <div className="sidebar-content">
            <WorkspaceTree
              key={`${resourceUiKey}:workspaces`}
              heading={mobile ? undefined : <SidebarBrand />}
              onSelect={(workspace) =>
                inspector.keepForWorkspace(workspace.workspace_id)
              }
              onSelectTab={(tab) =>
                inspector.keepForWorkspace(tab.workspace_id)
              }
              onOpenEditor={(workspace) =>
                inspector.openEditor(workspace.workspace_id)
              }
              onSelectSession={(pane) =>
                inspector.keepForWorkspace(pane.workspace_id, pane)
              }
              onOpenEditorForSession={inspector.openForPane}
            />
          </div>
        </div>
        <div
          ref={shell.resizerRef}
          className="resizer"
          role="separator"
          aria-label={t("Resize sidebar")}
          aria-controls={SIDEBAR_ID}
          aria-orientation="vertical"
          aria-valuemin={MIN_SIDEBAR}
          aria-valuemax={MAX_SIDEBAR}
          aria-valuenow={shell.sidebarWidth}
          tabIndex={0}
          onPointerDown={shell.startSidebarResize}
          onKeyDown={shell.resizeSidebarWithKeyboard}
          title={t("Drag to resize sidebar")}
        />
        <main className="main">
          <TabBar
            resourceKey={`${resourceUiKey}:tabs`}
            mobile={mobile}
            inspectorOpen={inspector.state?.open === true}
            onToggleInspector={inspector.toggle}
            leading={
              mobile ? null : (
                <SidebarToggle
                  sidebarHidden={shell.sidebarHidden}
                  onToggleSidebar={shell.toggleSidebar}
                />
              )
            }
            trailing={mobile ? null : <AppActions {...appActions} />}
          />
          <div className="workspace-surfaces">
            <WorkspaceStage
              inspector={inspector}
              resourceUiKey={resourceUiKey}
              connectionClient={connectionClient}
            >
              <TerminalPaneLayout
                terminalTheme={terminalTheme}
                uiScale={configuration.uiScale}
                fontFamily={configuration.terminalFontFamily}
                mobileShortcuts={configuration.mobileTerminalShortcuts}
                mobileSideShortcuts={configuration.mobileTerminalSideShortcuts}
                composerOpen={mobileControls.composerOpen}
                onComposerOpenChange={mobileControls.setComposerOpen}
                onOpenWorkspaceFile={inspector.openTerminalWorkspaceFile}
              />
            </WorkspaceStage>
          </div>
        </main>
      </div>
      {startupReady ? <StartupLayers /> : null}
      {viewportDebugEnabled ? <ViewportDebugOverlay /> : null}
      {paneJump.open ? <PaneJumpOverlay paneJump={paneJump} /> : null}
    </div>
  );
}
