import { useEffect, useRef } from "react";
import { agentSessionsStore } from "../agentSessions";
import { commandComboboxPanel } from "../components/CommandMenu";
import { configMenuPanel } from "../components/ConfigMenu";
import { connectionSwitcherPanel } from "../components/ConnectionSwitcherTrigger";
import {
  createWorkspaceDialog,
  promptEditorPanel,
  terminalComposerPanel,
  terminalFileLinkMenuPanel,
} from "../components/lazyPanels";
import { themedSelectPanel } from "../components/LazyThemedSelect";
import { textInputDialogPanel } from "../components/ModalDialogs";
import { preloadOverlays } from "../components/ui/lazyOverlays";
import { workspaceContextMenu } from "../components/WorkspaceTree";
import { LazyBoundary } from "../components/LazyBoundary";
import { prefetchWhenIdle } from "../idlePrefetch";
import { lazyPanel, lazyWithReload } from "../lazyWithReload";

// Surfaces that open on demand; Latched keeps them mounted afterwards.
export const workspaceInspectorPanel = lazyPanel("workspace-inspector", () =>
  import("../components/WorkspaceInspectorHost").then(
    (module) => module.WorkspaceInspectorPanel,
  ),
);
export const mobileTabSheet = lazyPanel("mobile-tab-sheet", () =>
  import("../components/MobileTabSheet").then(
    (module) => module.MobileTabSheet,
  ),
);
// The notice/update toasts and their queue load with the first notice.
export const noticeToastsPanel = lazyPanel("notice-toasts", () =>
  import("../components/NoticeToasts").then((module) => module.NoticeToasts),
);
// The agent browser view and noVNC load when a pane first opens it.
export const agentBrowserPanel = lazyPanel("agent-browser", () =>
  import("../components/AgentBrowserDialog").then(
    (module) => module.AgentBrowserDialog,
  ),
);
export const projectLauncherPanel = lazyPanel("project-launcher", () =>
  import("../components/ProjectLauncher").then(
    (module) => module.ProjectLauncher,
  ),
);
// A pane's agent view (transcript, Markdown, prompt box) loads with the first
// pane that shows one, so terminals start no later than before.
export const agentViewPanel = lazyPanel("agent-view", () =>
  import("../components/agentView/AgentView").then(
    (module) => module.AgentView,
  ),
);
// Delegated tooltips and overlay scrollbar thumbs load after the first output.
// The page works without them: a failed download leaves them out rather
// than reloading the page.
const LazyGlobalTooltip = lazyWithReload(
  "global-tooltip",
  () =>
    import("../components/GlobalTooltip").then((module) => ({
      default: module.GlobalTooltip,
    })),
  { optional: true },
);
const LazyOverlayScrollbarLayer = lazyWithReload(
  "overlay-scrollbars",
  () =>
    import("../components/OverlayScrollbarLayer").then((module) => ({
      default: module.OverlayScrollbarLayer,
    })),
  { optional: true },
);

// Once the terminal has output, fetch the surfaces people open next, most
// likely first, one chunk per idle period (skipped under Data Saver and 2G).
const IDLE_PREFETCH_DELAY_MS = 1000;
function idlePrefetchLoaders(mobile: boolean) {
  return [
    // Only where the bridge runs agent sessions.
    ...(agentSessionsStore.getState().available
      ? [agentViewPanel.preload]
      : []),
    ...(mobile ? [terminalComposerPanel.preload] : []),
    workspaceInspectorPanel.preload,
    commandComboboxPanel.preload,
    configMenuPanel.preload,
    connectionSwitcherPanel.preload,
    workspaceContextMenu.preload,
    preloadOverlays,
    themedSelectPanel.preload,
    textInputDialogPanel.preload,
    terminalFileLinkMenuPanel.preload,
    createWorkspaceDialog.preload,
    projectLauncherPanel.preload,
    ...(mobile ? [mobileTabSheet.preload] : [promptEditorPanel.preload]),
  ];
}

export function useIdlePrefetch(startupReady: boolean, mobile: boolean) {
  const startedRef = useRef(false);
  const mobileRef = useRef(mobile);
  mobileRef.current = mobile;
  useEffect(() => {
    if (!startupReady || startedRef.current) return;
    const timer = window.setTimeout(() => {
      startedRef.current = true;
      // The terminal chunk is already on its way; start after it arrives.
      void import("../components/TerminalView").then(
        () => void prefetchWhenIdle(idlePrefetchLoaders(mobileRef.current)),
        () => undefined,
      );
    }, IDLE_PREFETCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [startupReady]);
}

/** Layers that wait for the startup gate (first terminal output). */
export function StartupLayers() {
  return (
    <>
      <LazyBoundary quiet>
        <LazyGlobalTooltip />
      </LazyBoundary>
      <LazyBoundary quiet>
        <LazyOverlayScrollbarLayer />
      </LazyBoundary>
    </>
  );
}
