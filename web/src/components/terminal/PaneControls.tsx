import { Scaling } from "lucide-react";
import { t } from "../../i18n";
import type { usePaneControl } from "../../usePaneControl";
import { Button } from "../ui/Button";
import { keepFocus } from "../ui/keepFocus";

/**
 * Who controls the pane, and the button that takes control. One device types
 * into a pane and sizes it; the others follow. Icon only: the status is the
 * button's tooltip, and announced.
 */
export function PaneControls({
  control,
  onTakeControl,
}: {
  control: ReturnType<typeof usePaneControl>;
  onTakeControl?: () => void;
}) {
  const { access, busy } = control;
  const here = access.canResize;
  const locked = access.protectedUntil > Date.now();
  const device =
    access.display?.name ?? (access.ownsInput ? null : access.ownerName);
  const status = here
    ? t("Controlled here")
    : device
      ? t("Viewing - controlled by {device}", { device })
      : t("Viewing");
  const hint = here
    ? t("This device types into the pane and sizes it")
    : locked
      ? t("Another collaborator has protected control")
      : t("Take control");
  return (
    <div className="pane-control" role="group" aria-label={t("Pane control")}>
      <Button
        icon
        aria-label={t("Take control")}
        aria-pressed={here}
        data-tooltip={`${status} · ${hint}`}
        disabled={busy || locked}
        onMouseDown={keepFocus}
        onClick={() => {
          if (here) return;
          onTakeControl?.();
          void control.takeControl();
        }}
      >
        <Scaling size={14} />
        {/* Spoken when the control moves; the tooltip shows it. */}
        <span className="pane-control-status" role="status">
          {status}
        </span>
      </Button>
    </div>
  );
}
