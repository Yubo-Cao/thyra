// Native terminal sessions do not consume collaboration snapshots. Coalesce
// only plain activity transitions. Titles, completion and prompts are events
// in their own right and must never be hidden by a later "working" report.
export function createCompactEvents() {
  const pending = new Map<string, () => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (event: unknown, send: () => void) => {
    const { event: name, data } = event as {
      event: string;
      data?: Record<string, unknown>;
    };
    if (typeof name !== "string") return send();
    // Native viewers need ownership changes to follow the sizing device.
    if (
      (name.startsWith("collaboration.") && name !== "collaboration.display") ||
      name === "collaboration_updated"
    )
      return;
    const pane = data?.pane_id;
    if (typeof pane === "string") {
      const status =
        name === "pane.agent_status_changed" ||
        name === "pane_agent_status_changed";
      if (
        status ||
        name === "pane.closed" ||
        name === "pane_closed" ||
        name === "pane.agent_detected" ||
        name === "pane_agent_detected"
      )
        pending.delete(pane);
      if (
        status &&
        (data?.agent_status === "idle" || data?.agent_status === "working") &&
        Object.keys(data).every((key) =>
          ["type", "pane_id", "workspace_id", "agent", "agent_status"].includes(
            key,
          ),
        )
      ) {
        pending.set(pane, send);
        timer ??= setTimeout(() => {
          timer = undefined;
          const batch = [...pending.values()];
          pending.clear();
          for (const deliver of batch) deliver();
        }, 200);
        return;
      }
    }
    // Preserve ordering across workspace and tab topology changes.
    if (name.startsWith("workspace.") || name.startsWith("tab.")) {
      for (const deliver of pending.values()) deliver();
      pending.clear();
    }
    send();
  };
}
