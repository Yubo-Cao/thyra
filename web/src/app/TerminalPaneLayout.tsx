import type { TerminalTheme } from "../terminalEngine";
import {
  type ComponentProps,
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  followAgentSessions,
  useAgentPaneView,
  useAgentSessionsAvailable,
} from "../agentSessions";
import { LazyBoundary, LazyLoadFailed } from "../components/LazyBoundary";
import { PanePlaceholder } from "../components/terminal/PanePlaceholder";
import type { TerminalWorkspaceFileRequest } from "../components/TerminalView";
import { AgentIcon } from "../components/AgentIcon";
import { SplitMiniMap } from "../components/SplitMiniMap";
import { t } from "../i18n";
import { useLayoutPreferences } from "../layoutPreferences";
import { lazyWithReload } from "../lazyWithReload";
import type {
  MobileTerminalShortcutRows,
  MobileTerminalSideShortcuts,
} from "../mobileTerminalShortcuts";
import { paneDropPreviewRect } from "../paneDrop";
import {
  browserSplitLayout,
  paneLayoutNeedsSwitcher,
} from "../paneLayoutSizing";
import {
  FULL_STAGE_RECT,
  prefersReducedMotion,
  STAGE_MOTION_MS,
  type StageCell,
  stageCells,
  stageChange,
  stageMode,
  type StageRect,
  stageRect,
} from "../paneStage";
import type { Pane } from "../types";
import { useWorkspaceCan } from "../capabilities";
import { type State, store, useStoreSelector } from "../store";
import { selectPanesWithoutActivity } from "../agentOrder";
import { terminalTitle } from "../tabIdentity";
import { terminalMountKey } from "../terminalConnection";
import { useConnectionClient } from "../useConnectionClient";
import { agentViewPanel } from "./lazySurfaces";
import { blurActiveInput } from "./MobileControls";
import type { PaneStageMotion } from "./paneStageMotion";
import { usePaneDrag } from "./usePaneDrag";
import { useShallow } from "zustand/react/shallow";

const LazyTerminalView = lazyWithReload("terminal-view", () =>
  import("../components/TerminalView").then((module) => ({
    default: module.TerminalView,
  })),
);

export function TerminalLoadingFallback({
  label = t("Loading terminal"),
}: {
  label?: string;
}) {
  return (
    <div className="terminal-loading" role="status">
      <span className="terminal-loading-dot" />
      {label}
    </div>
  );
}

const AgentView = agentViewPanel.Component;

/**
 * A pane's content: the agent view when the pane (`agentPaneId`) has an agent
 * session and has not been switched to its terminal, else the terminal.
 */
function PaneContent({
  agentPaneId,
  ...props
}: ComponentProps<typeof LazyTerminalView> & { agentPaneId: string | null }) {
  const connectionId = useStoreSelector((state) => state.activeConnectionId);
  const view = useAgentPaneView(connectionId, agentPaneId);
  const failed = (
    <PanePlaceholder>
      <LazyLoadFailed />
    </PanePlaceholder>
  );
  if (view === "agent" && agentPaneId)
    return (
      <LazyBoundary
        fallback={
          <PanePlaceholder>
            <TerminalLoadingFallback label={t("Loading agent view")} />
          </PanePlaceholder>
        }
        errorFallback={failed}
      >
        <AgentView
          paneId={agentPaneId}
          uiScale={props.uiScale}
          onOpenWorkspaceFile={props.onOpenWorkspaceFile}
        />
      </LazyBoundary>
    );
  return (
    <LazyBoundary
      fallback={
        <PanePlaceholder>
          <TerminalLoadingFallback />
        </PanePlaceholder>
      }
      errorFallback={failed}
    >
      <LazyTerminalView {...props} agentView={view ?? undefined} />
    </LazyBoundary>
  );
}

type PaneLayoutSnapshot = NonNullable<State["layout"]>;
type PaneLayoutPaneSnapshot = PaneLayoutSnapshot["panes"][number];
type PaneLayoutSplitSnapshot = PaneLayoutSnapshot["splits"][number];

function overlapLength(
  aStart: number,
  aSize: number,
  bStart: number,
  bSize: number,
) {
  return Math.max(
    0,
    Math.min(aStart + aSize, bStart + bSize) - Math.max(aStart, bStart),
  );
}

function ratioBoundary(split: PaneLayoutSplitSnapshot) {
  return split.direction === "right"
    ? split.rect.x + split.rect.width * split.ratio
    : split.rect.y + split.rect.height * split.ratio;
}

function bestPaneNearSplit(
  panes: PaneLayoutPaneSnapshot[],
  split: PaneLayoutSplitSnapshot,
  side: "before" | "after",
  pointerPerpendicular: number,
) {
  const boundary = ratioBoundary(split);
  const edgeTolerance = 6;
  const containsPointer = (pane: PaneLayoutPaneSnapshot) =>
    split.direction === "right"
      ? pointerPerpendicular >= pane.rect.y &&
        pointerPerpendicular <= pane.rect.y + pane.rect.height
      : pointerPerpendicular >= pane.rect.x &&
        pointerPerpendicular <= pane.rect.x + pane.rect.width;
  const candidates = panes
    .map((pane) => {
      const edge =
        split.direction === "right"
          ? side === "before"
            ? pane.rect.x + pane.rect.width
            : pane.rect.x
          : side === "before"
            ? pane.rect.y + pane.rect.height
            : pane.rect.y;
      const perpendicularOverlap =
        split.direction === "right"
          ? overlapLength(
              pane.rect.y,
              pane.rect.height,
              split.rect.y,
              split.rect.height,
            )
          : overlapLength(
              pane.rect.x,
              pane.rect.width,
              split.rect.x,
              split.rect.width,
            );
      return {
        pane,
        edgeDistance: Math.abs(edge - boundary),
        perpendicularOverlap,
      };
    })
    .filter(
      ({ pane, edgeDistance, perpendicularOverlap }) =>
        edgeDistance <= edgeTolerance &&
        perpendicularOverlap > 0 &&
        containsPointer(pane),
    )
    .sort((a, b) => b.perpendicularOverlap - a.perpendicularOverlap);
  return candidates[0]?.pane ?? null;
}

function resizeTargetForSplit(
  layout: PaneLayoutSnapshot,
  split: PaneLayoutSplitSnapshot,
  dragSign: 1 | -1,
  pointerPerpendicular: number,
) {
  const side = dragSign > 0 ? "before" : "after";
  const pane = bestPaneNearSplit(
    layout.panes,
    split,
    side,
    pointerPerpendicular,
  );
  if (!pane) return null;
  const direction =
    split.direction === "right"
      ? dragSign > 0
        ? "right"
        : "left"
      : dragSign > 0
        ? "down"
        : "up";
  return { paneId: pane.pane_id, direction } as const;
}

export type TerminalPaneLayoutProps = {
  terminalTheme: TerminalTheme;
  uiScale: number;
  fontFamily: string;
  mobileShortcuts: MobileTerminalShortcutRows;
  mobileSideShortcuts: MobileTerminalSideShortcuts;
  composerOpen: boolean;
  onComposerOpenChange: (open: boolean) => void;
  onOpenWorkspaceFile: (request: TerminalWorkspaceFileRequest) => void;
};

// The motion loads after the first paint, off the startup path: until it
// has, layout changes apply at once.
let stageMotion: typeof import("./paneStageMotion") | null = null;
const loadStageMotion = () =>
  import("./paneStageMotion").then((module) => {
    stageMotion = module;
  });

type RenderedCell = StageCell & {
  pane: Pane | undefined;
  /** A closed pane's place among the cells, so its node never moves. */
  order?: number;
};

/**
 * The active tab's panes on one stage. Every pane of the tab stays mounted
 * (attached and live) in one cell whatever the mode, so switching between
 * single, split, zoomed and narrow layouts never remounts a terminal, and
 * a layout change animates instead of jumping (see `PaneStageMotion`).
 */
export function TerminalPaneLayout(props: TerminalPaneLayoutProps) {
  const s = useStoreSelector(
    useShallow((state) => ({
      activeConnectionId: state.activeConnectionId,
      connectionGeneration: state.connectionGeneration,
      layout: state.layout,
      panes: selectPanesWithoutActivity(state),
      selectedPaneId: state.selectedPaneId,
      connected: state.status === "connected" && !state.connectionPaused,
      terminalAttachEpoch: state.terminalAttachEpoch,
    })),
  );
  // Agent sessions are listed again after a reconnect, a socket change, or a
  // connection switch, like terminals attach again.
  const client = useConnectionClient();
  const agentSessions = useAgentSessionsAvailable();
  const { connected, terminalAttachEpoch } = s;
  useEffect(() => {
    void terminalAttachEpoch;
    return connected && agentSessions ? followAgentSessions(client) : undefined;
  }, [agentSessions, client, connected, terminalAttachEpoch]);
  const { mobile } = useLayoutPreferences();
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const [layoutElement, setLayoutElement] = useState<HTMLDivElement | null>(
    null,
  );
  // Too narrow for the splits side by side: show one terminal at a time.
  const [singleSplitView, setSingleSplitView] = useState(false);
  const layout = useMemo(
    () => s.layout && browserSplitLayout(s.layout),
    [s.layout],
  );
  // Dragging a divider resizes the pane for everyone: editors and up.
  const canResize = useWorkspaceCan(layout?.workspace_id, "edit");
  const visiblePanes =
    layout?.panes.filter((lp) =>
      s.panes.some((pane) => pane.pane_id === lp.pane_id),
    ) ?? [];
  const fallbackPaneId = visiblePanes[0]?.pane_id ?? null;
  const mode = stageMode(
    layout,
    visiblePanes.length,
    mobile || singleSplitView,
  );
  // Dragging a pane header onto another pane swaps or moves it; like
  // resizing it changes the tab for everyone.
  const canRearrange = canResize && mode === "split";
  const paneDrag = usePaneDrag(
    layout && { ...layout, panes: visiblePanes },
    layoutRef,
    canRearrange,
  );
  const activePaneId =
    visiblePanes.find((lp) => lp.pane_id === s.selectedPaneId)?.pane_id ??
    visiblePanes.find((lp) => lp.pane_id === layout?.focused_pane_id)
      ?.pane_id ??
    fallbackPaneId;
  const mountKeyForPane = (paneId: string | null) => {
    const terminalId =
      s.panes.find((pane) => pane.pane_id === paneId)?.terminal_id ?? null;
    return terminalMountKey(
      {
        connectionId: s.activeConnectionId,
        generation: s.connectionGeneration,
      },
      paneId,
      terminalId,
    );
  };
  const setLayoutContainer = useCallback((element: HTMLDivElement | null) => {
    layoutRef.current = element;
    setLayoutElement(element);
  }, []);
  const { uiScale } = props;
  useLayoutEffect(() => {
    if (!layoutElement || !layout) return setSingleSplitView(false);
    // The minimum split width counts terminal columns, whose font scales.
    const update = () =>
      setSingleSplitView(
        paneLayoutNeedsSwitcher(
          layout,
          (layoutElement.clientWidth * 100) / uiScale,
        ),
      );
    update();
    const observer = new ResizeObserver(update);
    observer.observe(layoutElement);
    return () => observer.disconnect();
  }, [layout, layoutElement, uiScale]);

  // Where each split last sat, so a zoomed-away pane keeps its box.
  const splitRects = useRef(new Map<string, StageRect>());
  const area = layout?.area;
  const laidOut = visiblePanes.map((lp) => ({
    paneId: lp.pane_id,
    rect: area ? stageRect(lp.rect, area) : FULL_STAGE_RECT,
  }));
  if (mode === "split")
    for (const { paneId, rect } of laidOut)
      splitRects.current.set(paneId, rect);
  // A zoomed tab lists only its zoomed pane: the others stay mounted where
  // this page last showed them. (A pane the layout does not list yet, such
  // as a split being created, waits for its box instead.)
  const hiddenPanes =
    mode === "zoomed" && layout
      ? s.panes
          .filter(
            (pane) =>
              pane.tab_id === layout.tab_id &&
              splitRects.current.has(pane.pane_id) &&
              !visiblePanes.some((lp) => lp.pane_id === pane.pane_id),
          )
          .map((pane) => pane.pane_id)
      : [];
  const cells: RenderedCell[] = (
    laidOut.length
      ? stageCells({
          mode,
          laidOut,
          hidden: hiddenPanes,
          activePaneId,
          keyOf: mountKeyForPane,
          remembered: (paneId) => splitRects.current.get(paneId),
        })
      : []
  ).map((cell) => ({
    ...cell,
    pane: s.panes.find((pane) => pane.pane_id === cell.paneId),
  }));
  // Before the first layout: the selected pane (or the empty state).
  if (!cells.length)
    cells.push({
      key: mountKeyForPane(activePaneId),
      paneId: activePaneId ?? "",
      rect: FULL_STAGE_RECT,
      shown: true,
      pane: undefined,
    });
  // A tab switch or a new connection replaces the stage without motion.
  const scope = `${s.activeConnectionId}\0${s.connectionGeneration}\0${layout?.tab_id ?? ""}`;
  const motionEnabled = !!stageMotion && !prefersReducedMotion();
  const signature = cells
    .map(
      ({ key, shown, rect }) =>
        `${key}:${shown ? 1 : 0}:${rect.left}:${rect.top}:${rect.width}:${rect.height}`,
    )
    .join("|");

  // Closed panes stay a moment, fading and shrinking where they were. Derived
  // while rendering, so the commit that drops a pane already keeps its cell.
  const [ghosts, setGhosts] = useState<RenderedCell[]>([]);
  // A new pane grows in empty and starts its terminal once it has landed:
  // a terminal starting up mid-motion would stall its siblings' frames.
  const [opening, setOpening] = useState<string[]>([]);
  const [previous, setPrevious] = useState({ scope, signature, cells });
  if (previous.scope !== scope) {
    if (ghosts.length) setGhosts([]);
    if (opening.length) setOpening([]);
    setPrevious({ scope, signature, cells });
  } else if (previous.signature !== signature) {
    const change = motionEnabled ? stageChange(previous.cells, cells) : null;
    const closed = (change?.exiting ?? [])
      .filter((cell) => !ghosts.some((ghost) => ghost.key === cell.key))
      .map(
        (cell): RenderedCell => ({
          ...(cell as RenderedCell),
          order: previous.cells.indexOf(cell as RenderedCell),
        }),
      );
    if (closed.length) setGhosts([...ghosts, ...closed]);
    if (change?.entering.length) setOpening([...opening, ...change.entering]);
    setPrevious({ scope, signature, cells });
  }
  useEffect(() => {
    if (!opening.length) return;
    const timer = setTimeout(() => setOpening([]), STAGE_MOTION_MS);
    return () => clearTimeout(timer);
  }, [opening]);
  const shownGhosts = ghosts.filter(
    (ghost) => !cells.some((cell) => cell.key === ghost.key),
  );
  // Closed panes keep their place: React then never moves their nodes, and
  // the terminal canvas keeps showing its last screen while it fades.
  const staged = cells.map((item) => ({ item, ghost: false }));
  for (const ghost of [...shownGhosts].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0),
  ))
    staged.splice(Math.min(ghost.order ?? staged.length, staged.length), 0, {
      item: ghost,
      ghost: true,
    });

  // Play each change once it is on the page.
  const cellElements = useRef(new Map<string, HTMLDivElement>());
  const ghostElements = useRef(new Map<string, HTMLDivElement>());
  const exiting = useRef(new Set<string>());
  const motion = useRef<PaneStageMotion | null>(null);
  useEffect(() => {
    if (!stageMotion) void loadStageMotion().catch(() => undefined);
  }, []);
  const committed = useRef<{ scope: string; cells: StageCell[] } | null>(null);
  useLayoutEffect(() => {
    const stage = layoutRef.current;
    const before = committed.current;
    committed.current = { scope, cells };
    if (stageMotion) motion.current ??= new stageMotion.PaneStageMotion();
    if (!stage || !before) return;
    if (before.scope !== scope || prefersReducedMotion()) {
      motion.current?.finish();
      return;
    }
    const change = stageChange(before.cells, cells);
    // A narrow view switches its shown split at once (the pane swipe has
    // its own motion); a split opening there grows in over the last one.
    motion.current?.run(stage, cellElements.current, change, {
      reveal: mode !== "switcher",
      conceal: mode !== "switcher" || change.entering.length > 0,
    });
    // `cells` is new every render; its signature says whether it moved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, scope]);
  useLayoutEffect(() => {
    for (const ghost of shownGhosts) {
      const element = ghostElements.current.get(ghost.key);
      if (!element || exiting.current.has(ghost.key)) continue;
      exiting.current.add(ghost.key);
      const gone = () => {
        exiting.current.delete(ghost.key);
        setGhosts((current) =>
          current.filter((item) => item.key !== ghost.key),
        );
      };
      if (motion.current) motion.current.exit(element, gone);
      else gone();
    }
  });
  useEffect(() => () => motion.current?.finish(), []);

  const dropTarget = mode === "split" ? paneDrag.drag?.target : undefined;
  const dropPane = dropTarget
    ? visiblePanes.find((lp) => lp.pane_id === dropTarget.paneId)
    : null;
  const dropRect =
    dropTarget && dropPane && area
      ? stageRect(paneDropPreviewRect(dropTarget.zone, dropPane.rect), area)
      : null;
  const areaWidth = Math.max(1, area?.width ?? 1);
  const areaHeight = Math.max(1, area?.height ?? 1);
  const startPaneResize = (
    e: React.PointerEvent<HTMLDivElement>,
    split: PaneLayoutSplitSnapshot,
  ) => {
    if (e.button !== 0 || !layout || !area) return;
    const container = layoutRef.current;
    if (!container) return;
    e.preventDefault();
    e.stopPropagation();

    const bounds = container.getBoundingClientRect();
    const horizontal = split.direction === "right";
    const startAxis = horizontal ? e.clientX : e.clientY;
    const pointerPerpendicular = horizontal
      ? area.y +
        ((e.clientY - bounds.top) / Math.max(1, bounds.height)) * areaHeight
      : area.x +
        ((e.clientX - bounds.left) / Math.max(1, bounds.width)) * areaWidth;
    const splitPixelSize = horizontal
      ? (split.rect.width / areaWidth) * bounds.width
      : (split.rect.height / areaHeight) * bounds.height;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = horizontal ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
    // Capture the pointer so pointerup still reaches the window (and restores
    // cursor/user-select) even when released outside the browser window.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer capture is best-effort; window listeners still apply.
    }

    const cancel = () => {
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", cancel, true);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
    };
    const finish = (event: PointerEvent) => {
      cancel();
      const endAxis = horizontal ? event.clientX : event.clientY;
      const deltaPx = endAxis - startAxis;
      if (Math.abs(deltaPx) < 4) return;
      const dragSign = deltaPx > 0 ? 1 : -1;
      const target = resizeTargetForSplit(
        layout,
        split,
        dragSign,
        pointerPerpendicular,
      );
      if (!target) return;
      const amount = Math.min(
        0.5,
        Math.abs(deltaPx) / Math.max(1, splitPixelSize),
      );
      void store.resizePane(target.paneId, target.direction, amount);
    };
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", cancel, true);
  };

  const percent = (rect: StageRect) => ({
    left: `${rect.left}%`,
    top: `${rect.top}%`,
    width: `${rect.width}%`,
    height: `${rect.height}%`,
  });
  const activePane = s.panes.find((pane) => pane.pane_id === activePaneId);
  const cell = (item: RenderedCell, ghost: boolean) => {
    const isActive = !ghost && item.paneId === (activePaneId ?? "");
    const dragSource =
      !ghost && paneDrag.drag?.sourcePaneId === item.paneId
        ? paneDrag.drag
        : null;
    const hidden = ghost || !item.shown;
    return (
      <div
        key={item.key}
        ref={(element) => {
          const elements = ghost ? ghostElements : cellElements;
          if (element) elements.current.set(item.key, element);
          else elements.current.delete(item.key);
        }}
        className={`pane-layout-cell ${isActive ? "is-active" : ""} ${!item.shown && !ghost ? "is-hidden" : ""} ${ghost ? "is-exiting" : ""} ${dragSource ? "is-drag-source" : ""} ${dragSource?.moving ? "is-drag-moving" : ""}`}
        data-pane-id={ghost ? undefined : item.paneId || undefined}
        inert={hidden}
        aria-hidden={hidden || undefined}
        style={percent(item.rect)}
        onPointerDownCapture={(event) => {
          // Input, microphone and display controls act on their own
          // pane. Opening them is not a request to move the cursor.
          if (
            mode !== "split" ||
            (event.target instanceof Element &&
              event.target.closest(".terminal-pane-head button"))
          )
            return;
          if (!isActive) void store.focusPane(item.paneId);
        }}
      >
        {opening.includes(item.key) ? (
          <PanePlaceholder>{null}</PanePlaceholder>
        ) : (
          <PaneContent
            {...props}
            paneId={item.paneId || undefined}
            agentPaneId={item.paneId || null}
            closingPane={ghost ? item.pane : undefined}
            showMobileKeys={isActive}
            composerOpen={isActive && props.composerOpen}
            onComposerOpenChange={
              isActive ? props.onComposerOpenChange : undefined
            }
          />
        )}
      </div>
    );
  };

  return (
    <div className={`pane-stage ${mode === "switcher" ? "is-switcher" : ""}`}>
      {/* Phones and narrow windows show one split at a time, under a map of
          the tab's splits: tap a region to switch to that terminal. */}
      {mode === "switcher" && layout ? (
        <div className="split-bar">
          <SplitMiniMap
            layout={layout}
            panes={s.panes}
            activePaneId={activePaneId}
            onPointerDown={blurActiveInput}
            onSelect={(paneId) => void store.focusPane(paneId)}
          />
          {activePane ? (
            <span className="split-bar-name">
              {activePane.agent ? (
                <AgentIcon agent={activePane.agent} compact />
              ) : null}
              <span>{terminalTitle(activePane)}</span>
            </span>
          ) : null}
        </div>
      ) : null}
      <div
        ref={setLayoutContainer}
        className={`pane-layout ${canRearrange ? "can-rearrange" : ""}`}
        aria-label={mode === "split" ? t("Splits") : undefined}
        onPointerDown={canRearrange ? paneDrag.onPointerDown : undefined}
        style={
          {
            "--stage-motion-ms": `${motionEnabled ? STAGE_MOTION_MS : 0}ms`,
          } as CSSProperties
        }
      >
        {staged.map(({ item, ghost }) => cell(item, ghost))}
        {dropRect ? (
          <div
            className="pane-drop-preview"
            aria-hidden="true"
            style={percent(dropRect)}
          />
        ) : null}
        {(canResize && mode === "split" && layout ? layout.splits : []).map(
          (split) => {
            const horizontal = split.direction === "right";
            const boundary = ratioBoundary(split);
            const left = ((boundary - (area?.x ?? 0)) / areaWidth) * 100;
            const top = ((boundary - (area?.y ?? 0)) / areaHeight) * 100;
            const box = area ? stageRect(split.rect, area) : FULL_STAGE_RECT;
            return (
              <div
                key={split.id}
                className={`pane-resize-handle ${horizontal ? "is-vertical" : "is-horizontal"}`}
                style={
                  horizontal
                    ? {
                        left: `${left}%`,
                        top: `${box.top}%`,
                        height: `${box.height}%`,
                      }
                    : {
                        top: `${top}%`,
                        left: `${box.left}%`,
                        width: `${box.width}%`,
                      }
                }
                onPointerDown={(event) => startPaneResize(event, split)}
                role="separator"
                aria-orientation={horizontal ? "vertical" : "horizontal"}
              />
            );
          },
        )}
      </div>
    </div>
  );
}
