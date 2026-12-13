import {
  AlignLeft,
  Bell,
  BellRing,
  Columns2,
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
import { agentStatusText } from "../../agentOrder";
import { openAgentBrowser, useAgentBrowserAvailable } from "../../agentBrowser";
import { type AgentPaneView, setAgentPaneView } from "../../agentSessions";
import { t } from "../../i18n";
import { shortcutTitle } from "../../shortcutPreferences";
import { setPaneWatched, usePaneWatched } from "../../paneWatch";
import { store, useStoreSelector } from "../../store";
import { copyTextFromUserGesture } from "../../terminalClipboard";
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
import { SegmentedControl } from "../ui/SegmentedControl";
import { Token } from "../ui/Token";
import { InlineTextInput } from "../ui/InlineTextInput";

/** Double clicks on these keep their own meaning and do not rename. */
const PANE_HEADER_CONTROL =
  'button, a, input, textarea, select, [contenteditable], [role="button"]';

const preventPaneActionFocus = (e: PointerEvent<HTMLElement>) => {
  e.preventDefault();
  e.currentTarget.blur();
};

async function copyPaneId(paneId: string) {
  try {
    await copyTextFromUserGesture(paneId);
    store.notify({
      kind: "success",
      message: t("Pane ID copied"),
      detail: paneId,
      autoDismissMs: 2500,
    });
  } catch (error) {
    store.notify({
      kind: "error",
      message: t("Could not copy pane ID"),
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The pane's identity, layout control, and split/zoom/close actions. */
export function TerminalPaneHeader({
  pane,
  paneName,
  isActivePane,
  control,
  onEnableInput,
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
}: {
  pane: Pane;
  paneName: string;
  isActivePane: boolean;
  /** Terminal input and size control; the agent view has neither. */
  control?: ReturnType<typeof usePaneControl>;
  onEnableInput?: () => void;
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
}) {
  const access = control?.access ?? { readOnly, viewOnly: readOnly };
  const [renaming, setRenaming] = useState(false);
  const connectionId = useStoreSelector((state) => state.activeConnectionId);
  const watched = usePaneWatched(connectionId, pane.pane_id);
  const browser = useAgentBrowserAvailable(connectionId) && !!pane.agent;
  const scrollReason =
    endpointAvailable && store.terminalScrollReason(pane.terminal_id);
  return (
    <>
      <div
        className={`terminal-pane-head ui-bar ${isActivePane ? "is-active" : ""}`}
        onDoubleClick={(event) => {
          if (access.readOnly) return;
          if (
            event.target instanceof Element &&
            event.target.closest(PANE_HEADER_CONTROL)
          )
            return;
          setRenaming(true);
        }}
      >
        <div className="terminal-pane-identity" title={pane.cwd ?? paneName}>
          {pane.agent ? (
            <AgentStatusIcon agent={pane.agent} status={pane.agent_status} />
          ) : (
            <SquareTerminal
              className="terminal-pane-shell-icon"
              size={14}
              aria-hidden="true"
            />
          )}
          {renaming ? (
            <InlineTextInput
              className="terminal-pane-name"
              initialValue={pane.label ?? ""}
              placeholder={paneName}
              ariaLabel={t("Rename pane")}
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
            <span className="terminal-pane-name">{paneName}</span>
          )}
          <Token
            code
            className="terminal-pane-id"
            role="button"
            tabIndex={0}
            title={t("Pane {paneId} - click to copy", {
              paneId: pane.pane_id,
            })}
            aria-label={t("Copy pane ID {paneId}", { paneId: pane.pane_id })}
            onPointerDown={preventPaneActionFocus}
            onClick={() => void copyPaneId(pane.pane_id)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              void copyPaneId(pane.pane_id);
            }}
          >
            {pane.pane_id}
          </Token>
          {status !== undefined ? (
            status
          ) : pane.agent && shouldShowAgentStatusLabel(pane.agent_status) ? (
            <span
              className={`${agentClass(pane.agent_status)} terminal-pane-status`}
            >
              {agentStatusText(pane.agent_status)}
            </span>
          ) : null}
        </div>
        <span className="ui-bar-spacer" />
        {scrollReason ? (
          <Token tone="warning" role="status" title={scrollReason}>
            {t("No history")}
          </Token>
        ) : null}
        {access.readOnly ? (
          <Token tone="info" icon={<Eye size={11} />}>
            {t("Viewing")}
          </Token>
        ) : control ? (
          <PaneControls control={control} onEnableInput={onEnableInput} />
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
        <div
          className="terminal-pane-toolbar"
          aria-label={t("Pane actions")}
          style={access.readOnly ? { display: "none" } : undefined}
        >
          {pane.agent ? (
            <IconButton
              className="terminal-pane-action"
              aria-pressed={watched}
              label={
                watched
                  ? t("Stop watching this agent")
                  : t("Watch this agent: chime when it finishes or needs input")
              }
              onPointerDown={preventPaneActionFocus}
              onClick={() =>
                setPaneWatched(connectionId, pane.pane_id, !watched)
              }
              icon={watched ? <BellRing size={14} /> : <Bell size={14} />}
            />
          ) : null}
          {browser ? (
            <IconButton
              className="terminal-pane-action"
              label={t("Open agent browser")}
              onPointerDown={preventPaneActionFocus}
              onClick={() =>
                openAgentBrowser({
                  connectionId,
                  workspaceId: pane.workspace_id,
                  paneId: pane.pane_id,
                })
              }
              icon={<Globe size={14} />}
            />
          ) : null}
          {promptEditor ? (
            <IconButton
              className="terminal-pane-action"
              aria-pressed={promptEditor.open}
              label={shortcutTitle(
                promptEditor.open
                  ? t("Hide prompt editor")
                  : t("Show prompt editor"),
                "promptEditor.toggle",
              )}
              onPointerDown={preventPaneActionFocus}
              onClick={promptEditor.toggle}
              icon={<TextCursorInput size={14} />}
            />
          ) : null}
          {remoteMicButton}
          {voiceTyping ? (
            <TerminalVoiceButton
              voice={voiceTyping}
              className="terminal-pane-action"
              iconSize={14}
              disabledReason={voiceTypingDisabledReason ?? null}
            />
          ) : null}
          {onEndAgentSession ? (
            <IconButton
              className="terminal-pane-action"
              disabled={access.viewOnly}
              label={t("End the agent session and go back to the shell")}
              onPointerDown={preventPaneActionFocus}
              onClick={onEndAgentSession}
              icon={<LogOut size={14} />}
            />
          ) : null}
          {!paneZoomed ? (
            <>
              <IconButton
                className="terminal-pane-action"
                disabled={access.viewOnly}
                label={t("Split pane right")}
                onPointerDown={preventPaneActionFocus}
                onClick={() => store.splitPane(pane.pane_id, "right")}
                icon={<Columns2 size={14} />}
              />
              <IconButton
                className="terminal-pane-action"
                disabled={access.viewOnly}
                label={t("Split pane down")}
                onPointerDown={preventPaneActionFocus}
                onClick={() => store.splitPane(pane.pane_id, "down")}
                icon={<Rows2 size={14} />}
              />
            </>
          ) : null}
          {canClosePane || paneZoomed ? (
            <IconButton
              className="terminal-pane-action"
              disabled={access.viewOnly}
              label={paneZoomed ? t("Restore pane") : t("Maximize pane")}
              onPointerDown={preventPaneActionFocus}
              onClick={() => store.zoomPane(pane.pane_id)}
              icon={
                paneZoomed ? <Minimize2 size={14} /> : <Maximize2 size={14} />
              }
            />
          ) : null}
          {canClosePane ? (
            <IconButton
              className="terminal-pane-action"
              tone="danger"
              disabled={access.viewOnly}
              label={t("Close pane")}
              onPointerEnter={() => void terminalConfirmDialog.preload()}
              onPointerDown={preventPaneActionFocus}
              onClick={onClosePane}
              icon={<X size={14} />}
            />
          ) : null}
        </div>
      </div>
      {control?.error ? (
        <div className="pane-control-error" role="alert">
          {control.error}
        </div>
      ) : null}
    </>
  );
}
