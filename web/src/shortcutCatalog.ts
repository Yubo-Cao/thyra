import { msg, t } from "./i18n";
import { SHORTCUT_NUMBERS, type ShortcutId } from "./shortcutBindings";
// Labels and groups are English source text marked with msg(); render them
// with shortcutDescriptionLabel() and t(group).
export type ShortcutDescription = {
  id: ShortcutId;
  label: string;
  group: string;
  values?: Record<string, number>;
};
type Description = [ShortcutId, string, string, Record<string, number>?];
const descriptions: Description[] = [
  ["command.menu", msg("Open or close the command menu"), msg("Global")],
  ["sidebar.toggle", msg("Toggle the desktop sidebar"), msg("Global")],
  ["inspector.toggle", msg("Toggle the Workspace Inspector"), msg("Global")],
  [
    "inspector.expand",
    msg("Expand or restore the Inspector on desktop"),
    msg("Global"),
  ],
  ["zen.toggle", msg("Toggle Zen mode on desktop"), msg("Global")],
  ["ui.zoomIn", msg("Make all text and UI larger"), msg("Global")],
  ["ui.zoomOut", msg("Make all text and UI smaller"), msg("Global")],
  ["ui.zoomReset", msg("Reset text and UI size"), msg("Global")],
  [
    "fullscreen.toggle",
    msg("Enter or leave full screen, capturing browser shortcuts"),
    msg("Global"),
  ],
  ["panes.recent", msg("Open the recent tab switcher"), msg("Global")],
  ["panes.search", msg("Search tabs and agents"), msg("Global")],
  ["workspaces.open", msg("Open Workspaces"), msg("Global")],
  ["tab.create", msg("Create a tab"), msg("Tabs & splits")],
  [
    "tab.close",
    msg("Close the active split, or a tab with one terminal"),
    msg("Tabs & splits"),
  ],
  ["tab.previous", msg("Switch to the previous tab"), msg("Tabs & splits")],
  ["tab.next", msg("Switch to the next tab"), msg("Tabs & splits")],
  ["pane.left", msg("Focus the split to the left"), msg("Tabs & splits")],
  ["pane.right", msg("Focus the split to the right"), msg("Tabs & splits")],
  ["pane.up", msg("Focus the split above"), msg("Tabs & splits")],
  ["pane.down", msg("Focus the split below"), msg("Tabs & splits")],
  [
    "pane.splitRight",
    msg("Split the active terminal right"),
    msg("Tabs & splits"),
  ],
  [
    "pane.splitDown",
    msg("Split the active terminal down"),
    msg("Tabs & splits"),
  ],
  ["pane.zoom", msg("Zoom or restore the active split"), msg("Tabs & splits")],
  ...SHORTCUT_NUMBERS.map(
    (number): Description => [
      `tab.${number}`,
      msg("Switch to tab {number}"),
      msg("Tabs & splits"),
      { number },
    ],
  ),
  ...SHORTCUT_NUMBERS.map(
    (number): Description => [
      `command.${number}`,
      msg("Run numbered action {number} in the command menu"),
      msg("Command menu"),
      { number },
    ],
  ),
  [
    "terminal.pageUp",
    msg("Page up in the application or shell history"),
    msg("Terminal"),
  ],
  [
    "terminal.pageDown",
    msg("Page down in the application or shell history"),
    msg("Terminal"),
  ],
  [
    "terminal.halfPageUp",
    msg("Scroll history up half a page"),
    msg("Terminal"),
  ],
  [
    "terminal.halfPageDown",
    msg("Scroll history down half a page"),
    msg("Terminal"),
  ],
  [
    "terminal.multiline",
    msg("Send multiline Enter to the agent"),
    msg("Terminal"),
  ],
  [
    "terminal.altEnter",
    msg("Send Alt-modified Enter to the agent"),
    msg("Terminal"),
  ],
  [
    "terminal.ctrlEnter",
    msg("Send Ctrl-modified Enter to the agent"),
    msg("Terminal"),
  ],
  [
    "terminal.lineStart",
    msg("Move to the beginning of the input line"),
    msg("Terminal"),
  ],
  [
    "terminal.lineEnd",
    msg("Move to the end of the input line"),
    msg("Terminal"),
  ],
  [
    "terminal.deleteToStart",
    msg("Delete to the beginning of the input line"),
    msg("Terminal"),
  ],
  ["terminal.copy", msg("Copy selected terminal text"), msg("Terminal")],
  ["terminal.paste", msg("Paste text or images"), msg("Terminal")],
  [
    "terminal.link",
    msg("Open links or preview workspace paths"),
    msg("Terminal"),
  ],
  [
    "composer.send",
    msg("Send the terminal composer draft"),
    msg("Terminal composer"),
  ],
  [
    "promptEditor.toggle",
    msg("Show or hide the prompt editor of an agent terminal"),
    msg("Terminal composer"),
  ],
  [
    "promptEditor.focus",
    msg("Move focus between the terminal and its prompt editor"),
    msg("Terminal composer"),
  ],
  [
    "voice.pushToTalk",
    msg("Voice typing: hold to talk, tap to start or insert"),
    msg("Terminal"),
  ],
  [
    "terminal.remoteMic",
    msg(
      "Speak to the agent through the host microphone: press to start, again to send",
    ),
    msg("Terminal"),
  ],
];
export const SHORTCUT_CATALOG: ShortcutDescription[] = descriptions.map(
  ([id, label, group, values]) => ({ id, label, group, values }),
);

/** The translated action title of a catalog entry. */
export function shortcutDescriptionLabel(item: ShortcutDescription): string {
  return t(item.label, item.values);
}
