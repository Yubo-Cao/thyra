import {
  AlignLeft,
  Bell,
  BellRing,
  Columns2,
  Ellipsis,
  Eye,
  Globe,
  LogOut,
  Maximize2,
  MessageSquareText,
  Minimize2,
  Rows2,
  SquareTerminal,
  TextCursorInput,
  X,
} from "lucide-react";
import type { TerminalPreviewMode } from "./TerminalPreview";
import { type PointerEvent, type ReactNode, useState } from "react";
import { createPortal } from "react-dom";
import { paneStatusText, paneWaitDetail } from "../../agentOrder";
import { openAgentBrowser, useAgentBrowserAvailable } from "../../agentBrowser";
import { type AgentPaneView, setAgentPaneView } from "../../agentSessions";
import { t } from "../../i18n";
import {
  type PaneToolbarPlacement,
  usePaneToolbarSlot,
} from "../../paneToolbarSlot";
import { shortcutTitle } from "../../shortcutPreferences";
import { setPaneWatched, usePaneWatched } from "../../paneWatch";
import { store, useStoreSelector } from "../../store";
import type { Pane } from "../../types";
import type { usePaneControl } from "../../usePaneControl";
import { agentClass } from "../../utils";
import { shouldShowAgentStatusLabel } from "../agentSession";
import { AgentStatusIcon } from "../AgentStatusIcon";
import { terminalConfirmDialog } from "../lazyPanels";
import {
  type TerminalVoiceTyping,
  TerminalVoiceButton,
} from "../TerminalVoiceTyping";
import { PaneControls } from "./PaneControls";
import { keepFocus } from "../ui/keepFocus";
import { IconButton } from "../ui/IconButton";
import { Menu, type MenuItem } from "../ui/Menu";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Token } from "../ui/Token";
import { InlineTextInput } from "../ui/InlineTextInput";
import "./PaneToolbar.css";

/** Double clicks on these keep their own meaning and do not rename. */
const PANE_IDENTITY_CONTROL =
  'button, a, input, textarea, select, [contenteditable], [role="button"]';

const preventPaneActionFocus = (e: PointerEvent<HTMLElement>) => {
  e.preventDefault();
  e.currentTarget.blur();
};

type PaneToolbarProps = {
  pane: Pane;
  paneName: string;
  /** Set by the stage for its active pane only; others render nothing. */
  placement?: PaneToolbarPlacement;
  /** Whether the pane shares its tab: then its name leads the toolbar. */
  splitTab: boolean;
  /** Terminal input and size control; the agent view has neither. */
  control?: ReturnType<typeof usePaneControl>;
  onTakeControl?: () => void;
  remoteMicButton?: ReactNode;
  voiceTyping?: TerminalVoiceTyping;
  voiceTypingDisabledReason?: string | null;
  paneZoomed: boolean;
  canClosePane: boolean;
  endpointAvailable: boolean;
  onClosePane: () => void;
  /** How an input-only device previews the pane. */
  previewMode?: TerminalPreviewMode;
  onPreviewModeChange?: (mode: TerminalPreviewMode) => void;
  /** The desktop prompt editor toggle, on agent panes this viewer may type in. */
  promptEditor?: { open: boolean; toggle: () => void };
  /** Which view a pane with an agent session shows; offers the switch. */
  agentView?: AgentPaneView;
  /** Ends the pane's agent session; the pane goes back to its shell. */
  onEndAgentSession?: () => void;
  /** Replaces the agent status label (the agent view shows its session's). */
  status?: ReactNode;
  /** Without `control`: the viewer may not change the pane. */
  readOnly?: boolean;
};

/**
 * The active pane's identity, layout control, and split/zoom/close actions,
 * in the desktop tab row's pane slot (see paneToolbarSlot). The pane renders
 * it, so its state stays with the pane; the phone layout shows none.
 */
export function PaneToolbar(props: PaneToolbarProps) {
  const slot = usePaneToolbarSlot();
  if (!slot || !props.placement) return null;
  return createPortal(
    <PaneToolbarContent {...props} placement={props.placement} />,
    slot,
  );
}

type PaneAction = {
  id: string;
  label: string;
  icon: ReactNode;
  onClick: () => void;
  pressed?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onPointerEnter?: () => void;
};

function PaneToolbarContent({
  pane,
  paneName,
  placement,
  splitTab,
  control,
  onTakeControl,
  remoteMicButton,
  voiceTyping,
  voiceTypingDisabledReason,
  paneZoomed,
  canClosePane,
  endpointAvailable,
  onClosePane,
  previewMode,
  onPreviewModeChange,
  promptEditor,
  agentView,
  onEndAgentSession,
  status,
  readOnly = false,
}: PaneToolbarProps & { placement: PaneToolbarPlacement }) {
  const access = control?.access ?? { readOnly, viewOnly: readOnly };
  const [renaming, setRenaming] = useState(false);
  const connectionId = useStoreSelector((state) => state.activeConnectionId);
  const watched = usePaneWatched(connectionId, pane.pane_id);
  const browser = useAgentBrowserAvailable(connectionId) && !!pane.agent;
  const scrollReason =
    endpointAvailable && store.terminalScrollReason(pane.terminal_id);
  const statusLabel =
    status !== undefined ? (
      status
    ) : splitTab &&
      pane.agent &&
      shouldShowAgentStatusLabel(pane.agent_status) ? (
      <span
        className={`${agentClass(pane.agent_status)} pane-toolbar-status`}
        title={paneWaitDetail(pane)}
      >
        {paneStatusText(pane)}
      </span>
    ) : null;
  // Collapsed into one menu when the tab row is narrow (PaneToolbar.css).
  const actions: PaneAction[] = access.readOnly
    ? []
    : [
        ...(pane.agent
          ? [
              {
                id: "watch",
                pressed: watched,
                label: watched
                  ? t("Stop watching this agent")
                  : t(
                      "Watch this agent: chime when it finishes or needs input",
                    ),
                icon: watched ? <BellRing size={14} /> : <Bell size={14} />,
                onClick: () =>
                  setPaneWatched(connectionId, pane.pane_id, !watched),
              },
            ]
          : []),
        ...(browser
          ? [
              {
                id: "browser",
                label: t("Open agent browser"),
                icon: <Globe size={14} />,
                onClick: () =>
                  openAgentBrowser({
                    connectionId,
                    workspaceId: pane.workspace_id,
                    paneId: pane.pane_id,
                  }),
              },
            ]
          : []),
        ...(promptEditor
          ? [
              {
                id: "prompt-editor",
                pressed: promptEditor.open,
                label: shortcutTitle(
                  promptEditor.open
                    ? t("Hide prompt editor")
                    : t("Show prompt editor"),
                  "promptEditor.toggle",
                ),
                icon: <TextCursorInput size={14} />,
                onClick: promptEditor.toggle,
              },
            ]
          : []),
        ...(onEndAgentSession
          ? [
              {
                id: "end-session",
                disabled: access.viewOnly,
                label: t("End the agent session and go back to the shell"),
                icon: <LogOut size={14} />,
                onClick: onEndAgentSession,
              },
            ]
          : []),
        ...(!paneZoomed
          ? [
              {
                id: "split-right",
                disabled: access.viewOnly,
                label: t("Split right"),
                icon: <Columns2 size={14} />,
                onClick: () => void store.splitPane(pane.pane_id, "right"),
              },
              {
                id: "split-down",
                disabled: access.viewOnly,
                label: t("Split down"),
                icon: <Rows2 size={14} />,
                onClick: () => void store.splitPane(pane.pane_id, "down"),
              },
            ]
          : []),
        ...(canClosePane || paneZoomed
          ? [
              {
                id: "zoom",
                disabled: access.viewOnly,
                label: paneZoomed ? t("Restore pane") : t("Maximize pane"),
                icon: paneZoomed ? (
                  <Minimize2 size={14} />
                ) : (
                  <Maximize2 size={14} />
                ),
                onClick: () => void store.zoomPane(pane.pane_id),
              },
            ]
          : []),
        ...(canClosePane
          ? [
              {
                id: "close",
                danger: true,
                disabled: access.viewOnly,
                label: t("Close terminal"),
                icon: <X size={14} />,
                onClick: onClosePane,
                onPointerEnter: () => void terminalConfirmDialog.preload(),
              },
            ]
          : []),
      ];
  const menuItems: MenuItem[] = actions.map((action) => ({
    id: action.id,
    label: action.label,
    icon: action.icon,
    danger: action.danger,
    disabled: action.disabled,
    onAction: action.onClick,
  }));
  return (
    <div className="pane-toolbar" role="group" aria-label={t("Pane actions")}>
      {splitTab ? (
        // The drag handle for rearranging panes (usePaneDrag) and the
        // double-click target for renaming the pane.
        <div
          className={`pane-toolbar-identity ${
            placement.draggable ? "is-draggable" : ""
          }`}
          data-pane-drag={placement.draggable ? pane.pane_id : undefined}
          title={pane.cwd ?? paneName}
          onDoubleClick={(event) => {
            if (access.readOnly) return;
            if (
              event.target instanceof Element &&
              event.target.closest(PANE_IDENTITY_CONTROL)
            )
              return;
            setRenaming(true);
          }}
        >
          {pane.agent ? (
            <AgentStatusIcon agent={pane.agent} status={pane.agent_status} />
          ) : (
            <SquareTerminal
              className="pane-toolbar-shell-icon"
              size={14}
              aria-hidden="true"
            />
          )}
          {renaming ? (
            <InlineTextInput
              className="pane-toolbar-name"
              initialValue={pane.label ?? ""}
              placeholder={paneName}
              ariaLabel={t("Rename terminal")}
              onCancel={() => setRenaming(false)}
              onCommit={(value) => {
                setRenaming(false);
                const label = value.trim() || null;
                if (label !== (pane.label?.trim() || null)) {
                  void store.renamePane(pane.pane_id, label);
                }
              }}
            />
          ) : (
            <span className="pane-toolbar-name">{paneName}</span>
          )}
          {statusLabel}
        </div>
      ) : (
        statusLabel
      )}
      {scrollReason ? (
        <Token tone="warning" role="status" title={scrollReason}>
          {t("No history")}
        </Token>
      ) : null}
      {access.readOnly ? (
        <Token tone="info" icon={<Eye size={11} />}>
          {t("View only")}
        </Token>
      ) : control ? (
        <PaneControls control={control} onTakeControl={onTakeControl} />
      ) : null}
      {onPreviewModeChange ? (
        <IconButton
          aria-pressed={previewMode === "text"}
          onMouseDown={keepFocus}
          onClick={() =>
            onPreviewModeChange(previewMode === "text" ? "screen" : "text")
          }
          label={
            previewMode === "text"
              ? t("Show the screen preview")
              : t("Show the last lines as text")
          }
          icon={<AlignLeft size={14} />}
        />
      ) : null}
      {agentView ? (
        <SegmentedControl
          aria-label={t("Pane view")}
          value={agentView}
          onChange={(view) =>
            setAgentPaneView(connectionId, pane.pane_id, view)
          }
          options={[
            {
              value: "agent",
              label: <MessageSquareText size={14} aria-hidden="true" />,
              ariaLabel: t("Agent view"),
              title: t("Agent view"),
            },
            {
              value: "terminal",
              label: <SquareTerminal size={14} aria-hidden="true" />,
              ariaLabel: t("Terminal"),
              title: t("Terminal"),
            },
          ]}
        />
      ) : null}
      {access.readOnly ? null : (
        <>
          {remoteMicButton}
          {voiceTyping ? (
            <TerminalVoiceButton
              voice={voiceTyping}
              className="pane-toolbar-action"
              iconSize={14}
              disabledReason={voiceTypingDisabledReason ?? null}
            />
          ) : null}
        </>
      )}
      {actions.length ? (
        <>
          <div className="pane-toolbar-actions">
            {actions.map((action) => (
              <IconButton
                key={action.id}
                className="pane-toolbar-action"
                aria-pressed={action.pressed}
                tone={action.danger ? "danger" : "neutral"}
                disabled={action.disabled}
                label={action.label}
                onPointerEnter={action.onPointerEnter}
                onPointerDown={preventPaneActionFocus}
                onClick={action.onClick}
                icon={action.icon}
              />
            ))}
          </div>
          <Menu
            aria-label={t("Pane actions")}
            header={{ title: paneName }}
            placement="bottom end"
            trigger={
              <IconButton
                className="pane-toolbar-more"
                label={t("More pane actions")}
                icon={<Ellipsis size={14} />}
              />
            }
            items={menuItems}
          />
        </>
      ) : null}
    </div>
  );
}
