import { ChevronDown, Eye, Keyboard, Pin, Scaling } from "lucide-react";
import { t } from "../../i18n";
import type { usePaneControl } from "../../usePaneControl";
import { Menu } from "../ui/Menu";
import { Button } from "../ui/Button";
import { keepFocus } from "../ui/keepFocus";

/**
 * The input claim and the display pin can be held separately or together.
 * Icons only: the input toggle, the take/view toggle (its status is its
 * tooltip, and announced), and the display menu.
 */
export function PaneControls({
  control,
  onEnableInput,
}: {
  control: ReturnType<typeof usePaneControl>;
  onEnableInput?: () => void;
}) {
  const { access, busy } = control;
  const input = access.ownsInput && !access.viewOnly;
  const pinned = access.display?.mine && access.display.pinned;
  const locked = access.protectedUntil > Date.now();
  const inputHint = input
    ? t("Stop sending input from this window")
    : locked
      ? t("Another collaborator has protected control")
      : access.ownerName
        ? t("Move input from {owner} to this window and keep the pane size", {
            owner: access.ownerName,
          })
        : t("Send keyboard, mouse and microphone input without resizing");
  const here = access.canResize;
  const status = here
    ? t("Controlled here")
    : access.display && !access.display.mine
      ? t("Viewing - sized by {device}", {
          device: access.display.name ?? t("Another device"),
        })
      : t("Viewing at the current size");
  const action = here ? t("View mode") : t("Take control");
  const resizeHint = !access.canSetDisplay
    ? t("Enable input before resizing another collaborator's pane")
    : pinned
      ? t("Stop keeping this pane sized for this device")
      : access.display?.active && !access.display.mine && access.display.name
        ? t(
            "Move sizing from {device} to this device and keep the current input",
            {
              device: access.display.name,
            },
          )
        : t("Keep this pane sized for this device without changing input");
  return (
    <div className="pane-control" role="group" aria-label={t("Pane control")}>
      <Button
        icon
        aria-label={t("Input")}
        aria-pressed={input}
        data-tooltip={`${t("Input")} · ${inputHint}`}
        disabled={busy || locked}
        onMouseDown={keepFocus}
        onClick={() => {
          if (!input) onEnableInput?.();
          void control.toggleInput();
        }}
      >
        <Keyboard size={14} />
      </Button>
      <Button
        icon
        aria-label={action}
        aria-pressed={here}
        data-tooltip={`${status} · ${
          here ? t("View without resizing. You can still type.") : action
        }`}
        disabled={busy || !access.canSetDisplay}
        onMouseDown={keepFocus}
        onClick={() => void (here ? control.watch() : control.takeControl())}
      >
        {pinned ? (
          <Pin size={14} />
        ) : access.viewing ? (
          <Eye size={14} />
        ) : (
          <Scaling size={14} />
        )}
        {/* Spoken when the control moves; the tooltip shows it. */}
        <span className="pane-control-status" role="status">
          {status}
        </span>
      </Button>
      <Menu
        aria-label={t("Display options")}
        header={{ title: status }}
        placement="bottom end"
        trigger={
          <Button
            icon
            className="pane-control-menu"
            aria-label={t("Display options")}
            data-tooltip={t("Display options")}
            disabled={busy}
          >
            <ChevronDown size={12} />
          </Button>
        }
        items={[
          {
            id: "view",
            label: t("View mode"),
            checked: access.viewing,
            onAction: () =>
              void (access.viewing ? control.takeControl() : control.watch()),
            disabled: access.viewing && !access.canSetDisplay,
          },
          {
            id: "pin",
            label: t("Resize here"),
            checked: !!pinned,
            description: resizeHint,
            disabled: !access.canSetDisplay,
            onAction: () => void control.toggleDisplayPin(),
          },
        ]}
      />
    </div>
  );
}
