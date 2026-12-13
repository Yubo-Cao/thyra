import { Keyboard, Scaling } from "lucide-react";
import { t } from "../../i18n";
import type { usePaneControl } from "../../usePaneControl";
import { Button } from "../ui/Button";
import { keepFocus } from "../ui/keepFocus";

/** The input claim and the display pin can be held separately or together. */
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
        aria-label={t("Input")}
        aria-pressed={input}
        data-tooltip={inputHint}
        disabled={busy || locked}
        onMouseDown={keepFocus}
        onClick={() => {
          if (!input) onEnableInput?.();
          void control.toggleInput();
        }}
      >
        <Keyboard size={14} />
        <span>{t("Input")}</span>
      </Button>
      <Button
        aria-label={t("Resize here")}
        aria-pressed={!!pinned}
        data-tooltip={resizeHint}
        disabled={busy || !access.canSetDisplay}
        onMouseDown={keepFocus}
        onClick={() => void control.toggleDisplay()}
      >
        <Scaling size={14} />
        <span>{t("Resize here")}</span>
      </Button>
    </div>
  );
}
