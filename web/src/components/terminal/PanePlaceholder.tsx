import type { ReactNode } from "react";

/**
 * A pane that is still loading (its view's code, or the first snapshot) or
 * failed to: an empty header row holds the pane's layout, so nothing moves
 * when the real pane arrives.
 */
export function PanePlaceholder({ children }: { children: ReactNode }) {
  return (
    <div className="terminal-shell">
      <div className="terminal-pane-head ui-bar" aria-hidden="true" />
      <div className="terminal-main">{children}</div>
    </div>
  );
}
