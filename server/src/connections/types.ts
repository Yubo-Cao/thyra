import type {
  ConnectionSummary,
  ConnectionLifecycleState,
} from "../../../shared/protocol/generated";
export const LEGACY_DEFAULT_CONNECTION_ID = "legacy-default";

export type ConnectionId = string;

export type ConnectionIdentity = {
  id: ConnectionId;
  label: string;
  source: string;
};

export type LegacyConnectionIdentity = ConnectionIdentity & {
  id: typeof LEGACY_DEFAULT_CONNECTION_ID;
  label: "Default";
  source: "legacy-config";
};

export type ConnectionState = ConnectionLifecycleState;
export type ConnectionStatus = Pick<
  ConnectionSummary,
  "id" | "label" | "source" | "is_default" | "state" | "generation" | "error"
>;

export const LEGACY_DEFAULT_CONNECTION: LegacyConnectionIdentity = {
  id: LEGACY_DEFAULT_CONNECTION_ID,
  label: "Default",
  source: "legacy-config",
};
