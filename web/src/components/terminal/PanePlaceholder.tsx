import type { ReactNode } from "react";

/**
 * A pane that is still loading (its view's code, or the first snapshot) or
 * failed to, in the pane's own frame so nothing moves when it arrives.
 */
export function PanePlaceholder({ children }: { children: ReactNode }) {
  return (
    <div className="terminal-shell">
      <div className="terminal-main">{children}</div>
    </div>
  );
}
