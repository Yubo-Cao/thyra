import { useEffect, useSyncExternalStore } from "react";
import { createLazyValue } from "../lazyValue";
import { cn } from "../utils";
import { AgentIcon } from "./AgentIcon";
import { agentStateKind } from "./agentSession";
import "./AgentStatusIcon.css";

// The static icon paints with the first screen; the character that acts out
// the agent's status takes its place once loaded.
const character = createLazyValue(
  async () => (await import("./AgentCharacter")).AgentCharacter,
);

export function AgentStatusIcon({
  agent,
  status,
  className,
}: {
  agent?: string;
  status?: string;
  className?: string;
}) {
  const stateKind = agentStateKind(status);
  const Character = useSyncExternalStore(
    character.subscribe,
    character.read,
  ).value;
  useEffect(() => character.load(), []);
  const icon = <AgentIcon agent={agent} compact />;
  return (
    <span className={cn("agent-status-icon", className)} aria-hidden="true">
      {Character ? (
        <Character agent={agent} mood={stateKind}>
          {icon}
        </Character>
      ) : (
        icon
      )}
      <span className={`agent-status-icon-dot is-${stateKind}`} />
    </span>
  );
}
