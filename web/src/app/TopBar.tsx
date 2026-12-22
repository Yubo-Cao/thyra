import { Globe, PanelLeftClose, PanelLeftOpen, Search } from "lucide-react";
import { openAgentBrowser, useAgentBrowserConnection } from "../agentBrowser";
import { MessageBoard } from "../components/MessageBoard";
import { IconButton } from "../components/ui/IconButton";
import { t } from "../i18n";
import { Suspense } from "react";
import { CommandMenu } from "../components/CommandMenu";
import { ConfigMenu } from "../components/ConfigMenu";
import type { ConfigurationProps } from "../components/ConfigurationDialog";
import { LazyConnectionSwitcher } from "../components/ConnectionSwitcherTrigger";
import { lazyWithReload } from "../lazyWithReload";
import { shortcutTitle } from "../shortcutPreferences";
import { SIDEBAR_ID } from "./shellLayout";
import type { WorkspaceInspector } from "./useWorkspaceInspector";

const LazyCollaborationBar = lazyWithReload("collaboration-bar", () =>
  import("../components/CollaborationBar").then((module) => ({
    default: module.CollaborationBar,
  })),
);

function Logo() {
  return (
    <img
      className="logo"
      src="/thyra-mark-48.png"
      srcSet="/thyra-mark-48.png 2x, /thyra-mark-72.png 3x"
      width={24}
      height={24}
      alt=""
    />
  );
}

/** Shows or hides the desktop sidebar; leads the desktop tab row. */
export function SidebarToggle({
  sidebarHidden,
  onToggleSidebar,
}: {
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
}) {
  const label = sidebarHidden ? t("Show sidebar") : t("Hide sidebar");
  return (
    <IconButton
      className="sidebar-toggle"
      label={label}
      tooltip={shortcutTitle(label, "sidebar.toggle")}
      icon={
        sidebarHidden ? (
          <PanelLeftOpen size={16} aria-hidden="true" />
        ) : (
          <PanelLeftClose size={16} aria-hidden="true" />
        )
      }
      aria-expanded={!sidebarHidden}
      aria-controls={SIDEBAR_ID}
      onClick={onToggleSidebar}
    />
  );
}

/** The desktop sidebar's header: the mark and the connection switcher. */
export function SidebarBrand() {
  return (
    <div className="sidebar-brand">
      <Logo />
      <LazyConnectionSwitcher />
    </div>
  );
}

function Collaborators({ startupReady }: { startupReady: boolean }) {
  return startupReady ? (
    <Suspense fallback={null}>
      <LazyCollaborationBar />
    </Suspense>
  ) : null;
}

type AppActionsProps = {
  mobile: boolean;
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
  onSearchPanes?: () => void;
  /** Remounts the menus when the connection changes. */
  resourceUiKey: string;
  startupReady: boolean;
  configuration: ConfigurationProps;
  zenMode: boolean;
  onZenModeChange: (zenMode: boolean) => void;
  inspector: Pick<WorkspaceInspector, "openEditor" | "openFile">;
  onOpenProjectLauncher: () => void;
};

/**
 * The app's own actions, as icons: who is connected (on the desktop), pane
 * search (desktop), the agent browser, the message board, the command menu
 * and the application menu. They end the desktop tab row and the phone's
 * top bar.
 */
export function AppActions({
  mobile,
  sidebarHidden,
  onToggleSidebar,
  onSearchPanes,
  resourceUiKey,
  startupReady,
  configuration,
  zenMode,
  onZenModeChange,
  inspector,
  onOpenProjectLauncher,
}: AppActionsProps) {
  const browserConnection = useAgentBrowserConnection();
  return (
    <>
      {!mobile ? <Collaborators startupReady={startupReady} /> : null}
      {!mobile ? (
        <IconButton
          label={t("Search tabs and agents")}
          tooltip={shortcutTitle(t("Search tabs and agents"), "panes.search")}
          icon={<Search size={15} aria-hidden="true" />}
          onClick={onSearchPanes}
          disabled={!onSearchPanes}
        />
      ) : null}
      {browserConnection ? (
        <IconButton
          label={t("Open browser")}
          icon={<Globe size={16} aria-hidden="true" />}
          onClick={() => openAgentBrowser({ connectionId: browserConnection })}
        />
      ) : null}
      <MessageBoard onOpenFile={inspector.openFile} />
      <CommandMenu
        key={`${resourceUiKey}:commands`}
        onOpenEditor={inspector.openEditor}
        onOpenFile={inspector.openFile}
        onOpenProjectLauncher={onOpenProjectLauncher}
        sidebarHidden={sidebarHidden}
        onToggleSidebar={mobile ? undefined : onToggleSidebar}
      />
      <ConfigMenu
        key={`${resourceUiKey}:config`}
        {...configuration}
        zenMode={zenMode}
        onZenModeChange={onZenModeChange}
      />
    </>
  );
}

/**
 * The phone's top bar over the workspace list: the brand, connection and
 * collaboration status, and the app actions. The terminal and Inspector
 * views hide it (CSS) and run to the top edge; it stays mounted so the
 * message board keeps announcing new messages there.
 */
export function TopBar({
  hidden,
  ...props
}: AppActionsProps & { hidden: boolean }) {
  return (
    <header className="topbar" hidden={hidden}>
      <div className="topbar-start">
        <div className="brand">
          <Logo />
          <span className="brand-title">Thyra</span>
        </div>
        <LazyConnectionSwitcher />
        <Collaborators startupReady={props.startupReady} />
      </div>
      <div className="topbar-actions">
        <AppActions {...props} />
      </div>
    </header>
  );
}
