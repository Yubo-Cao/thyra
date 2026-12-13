import type { RpcRequest, Scope } from "../../../shared/protocol/generated";
import {
  isBridgeGlobalMethod,
  type LegacyRoutingLogger,
  type ReadyConnectionRegistry,
  resolveReadyConnection,
} from "./protocol";

// Routing validates the two scope fields before dispatch.
export type ConnectionRpcRequest = Omit<RpcRequest, keyof Scope> &
  Partial<Record<keyof Scope, unknown>>;

export function isConnectionRpcEnvelope(
  value: unknown,
): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export type ResolvedRpcRoute<Runtime> =
  | {
      scope: "bridge";
    }
  | {
      scope: "connection";
      connectionId: string;
      generation: number;
      runtime: Runtime;
      isCurrent(): boolean;
      usedLegacyDefault: boolean;
    };

export function resolveRpcRoute<Runtime>(args: {
  request: ConnectionRpcRequest;
  registry: ReadyConnectionRegistry<Runtime>;
  legacyClient: object;
  legacyLogger?: LegacyRoutingLogger;
}): ResolvedRpcRoute<Runtime> {
  if (isBridgeGlobalMethod(args.request.method)) {
    if (
      Object.hasOwn(args.request, "connection_id") ||
      Object.hasOwn(args.request, "connection_generation")
    ) {
      throw new Error(
        "bridge-global method must not include connection identity",
      );
    }
    return { scope: "bridge" };
  }
  const resolved = resolveReadyConnection(
    args.registry,
    args.request.connection_id,
    args.request.connection_generation,
  );
  if (args.request.connection_id === undefined) {
    args.legacyLogger?.rpc(
      args.legacyClient,
      args.request.method,
      resolved.connectionId,
    );
  }
  if (args.request.connection_generation === undefined) {
    args.legacyLogger?.rpcGeneration(
      args.legacyClient,
      args.request.method,
      resolved.connectionId,
    );
  }
  return {
    scope: "connection",
    ...resolved,
  };
}
