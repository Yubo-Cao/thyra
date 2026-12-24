// Run every herdr-core result and push through the published protocol schemas.
// Native clients decode them strictly; a missing required field breaks them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { componentValidator } from "../../../scripts/protocol/validate";
import { serverLogger } from "../utils/logger";
import { createDisplayOwnership } from "./display-ownership";
import { HerdrCoreAdapter } from "./rpc-adapter";
import { createHerdrCoreTerminalBridge } from "./terminal-bridge";
import { findHcBinary, type IsolatedHc, startIsolatedHc } from "./test-hc";

type Component = Parameters<typeof componentValidator>[0];

/** `pane.focus_direction` -> `PaneFocusDirectionResult`. */
export function resultComponent(method: string): Component {
  const pascal = method
    .split(/[._]/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  return `${pascal}Result` as Component;
}

/** `layout.updated` -> `LayoutUpdatedEvent`, when the protocol names one. */
function eventComponent(event: string): Component | null {
  const name = resultComponent(event.replace("_", ".")).replace(
    /Result$/,
    "Event",
  );
  try {
    componentValidator(name as Component);
    return name as Component;
  } catch {
    return null;
  }
}

function conforms(component: Component, value: unknown, label: string) {
  const validate = componentValidator(component);
  const ok = validate(value);
  return ok
    ? null
    : `${label}: ${JSON.stringify(validate.errors)} in ${JSON.stringify(value).slice(0, 600)}`;
}

test("result component names follow the OpenRPC naming", () => {
  expect(resultComponent("pane.focus_direction")).toBe(
    "PaneFocusDirectionResult",
  );
  expect(resultComponent("terminal.link.resolve")).toBe(
    "TerminalLinkResolveResult",
  );
  expect(eventComponent("layout.updated")).toBe("LayoutUpdatedEvent");
  expect(eventComponent("pane_focused")).toBe("PaneFocusedEvent");
});

const hcBin = findHcBinary();

describe.skipIf(!hcBin)("herdr-core results match the shared protocol", () => {
  let hc: IsolatedHc;
  beforeAll(() => {
    hc = startIsolatedHc(hcBin!, "thyra-contract");
  });
  afterAll(() => hc?.dispose());

  test("workspace, tab, pane and terminal methods and their pushes", async () => {
    const problems: string[] = [];
    const adapter = new HerdrCoreAdapter({
      target: { kind: "socket", socketPath: hc.socketPath },
    });
    const events: Array<{ event: string; data: unknown }> = [];
    adapter.on("event", (ev) => events.push(ev));
    const sub = await adapter.subscribe();
    const cwd = hc.root;
    const argv = ["/bin/sh"];

    const call = async (method: string, params: Record<string, unknown>) => {
      let result: any;
      try {
        result = await adapter.call(method, params);
      } catch (error) {
        problems.push(`${method}: threw ${(error as Error).message}`);
        return undefined;
      }
      const problem = conforms(resultComponent(method), result, method);
      if (problem) problems.push(problem);
      return result;
    };

    const created = await call("workspace.create", {
      cwd,
      label: "Contract",
      argv,
    });
    const workspaceId: string = created.workspace.workspace_id;
    const rootPane: string = created.root_pane.pane_id;
    const rootTerminal: string = created.root_pane.terminal_id;

    const bridgeMessages: Array<Record<string, any>> = [];
    const ws = {
      data: { binaryFrames: false },
    } as unknown as ServerWebSocket<unknown>;
    const bridge = createHerdrCoreTerminalBridge({
      connectionId: "local",
      connectionGeneration: 1,
      client: adapter.client,
      resolveTerminalId: (id) => adapter.resolveTerminalId(id),
      logger: serverLogger.child("contract"),
      safeSend: (_ws, payload) => {
        if (typeof payload === "string")
          bridgeMessages.push(JSON.parse(payload));
        return true;
      },
      clientLabel: () => "contract",
      markRpcError: () => undefined,
      displayOwnership: createDisplayOwnership(),
      socketIdentity: () => ({
        participantId: "contract-participant",
        deviceKey: "device:contract",
      }),
    });

    const list = await call("workspace.list", {});
    const panes = await call("pane.list", { workspace_id: workspaceId });
    const listed = {
      ...list,
      endpoint_availability: bridge.endpointAvailability(
        panes.panes.map((p: { terminal_id: string }) => p.terminal_id),
      ),
    };
    const listProblem = conforms(
      "WorkspaceListResult",
      listed,
      "workspace.list+endpoint_availability",
    );
    if (listProblem) problems.push(listProblem);

    await call("workspace.rename", {
      workspace_id: workspaceId,
      label: "Renamed",
    });
    await call("tab.create", { workspace_id: workspaceId, cwd, argv });
    await call("tab.list", { workspace_id: workspaceId });
    const split = await call("pane.split", {
      target_pane_id: rootPane,
      direction: "right",
      cwd,
      argv,
    });
    const splitPane: string = split.pane.pane_id;
    await call("pane.layout", { pane_id: rootPane });
    await call("pane.rename", { pane_id: rootPane, label: "Named" });
    await call("pane.rename", { pane_id: rootPane, label: null });
    await call("pane.resize", {
      pane_id: rootPane,
      direction: "right",
      amount: 2,
    });
    await call("pane.zoom", { pane_id: rootPane });
    await call("pane.zoom", { pane_id: rootPane, mode: "off" });
    await call("pane.swap", {
      source_pane_id: rootPane,
      target_pane_id: splitPane,
    });
    await call("pane.move", {
      pane_id: rootPane,
      destination: { type: "tab", target_pane_id: splitPane, split: "right" },
    });
    await call("pane.focus_direction", {
      pane_id: rootPane,
      direction: "left",
    });
    await call("pane.send_text", { pane_id: splitPane, text: "true" });
    await call("pane.send_input", {
      pane_id: splitPane,
      text: "true",
      keys: ["Enter"],
    });
    await call("agent.list", {});

    const terminal = async (
      method: string,
      params: Record<string, unknown>,
    ) => {
      const id = `contract-${method}-${bridgeMessages.length}`;
      await bridge.handleTerminalRpc(ws, id, method, params, () => true);
      const reply = bridgeMessages.find((m) => m.id === id);
      if (!reply) {
        problems.push(`${method}: no reply`);
        return undefined;
      }
      if (reply.error) {
        problems.push(`${method}: error ${reply.error.message}`);
        return undefined;
      }
      const problem = conforms(resultComponent(method), reply.result, method);
      if (problem) problems.push(problem);
      return reply.result;
    };

    await terminal("terminal.attach", {
      terminal_id: rootTerminal,
      pane_id: rootPane,
      cols: 80,
      rows: 24,
      display: "take",
      frame_delta: true,
    });
    await terminal("terminal.input", {
      terminal_id: rootTerminal,
      data: Buffer.from("echo CONTRACT\r").toString("base64"),
    });
    await terminal("terminal.key", {
      terminal_id: rootTerminal,
      keys: [{ key: "Enter" }],
    });
    await terminal("terminal.resize", {
      terminal_id: rootTerminal,
      cols: 90,
      rows: 30,
    });
    await terminal("terminal.focus", { terminal_id: rootTerminal });
    await terminal("terminal.stream", {
      terminal_id: rootTerminal,
      paused: false,
    });
    await terminal("terminal.scroll", {
      terminal_id: rootTerminal,
      direction: "up",
      lines: 3,
      column: 1,
      row: 1,
      source: "wheel",
    });
    await terminal("terminal.history", { pane_id: rootPane, lines: 10 });
    await terminal("terminal.preview_text", { pane_id: rootPane, lines: 10 });
    await terminal("terminal.host_theme", {
      terminal_id: rootTerminal,
      appearance: "dark",
      foreground: "#ffffff",
      background: "#000000",
    });
    await terminal("terminal.display", { pane_id: rootPane, action: "take" });
    await terminal("terminal.link.resolve", {
      terminal_id: rootTerminal,
      row: 0,
      col: 0,
    });

    const deadline = Date.now() + 3_000;
    while (
      Date.now() < deadline &&
      !bridgeMessages.some((m) => m.terminal?.terminal_id === rootTerminal)
    )
      await Bun.sleep(25);
    const pushes = bridgeMessages.filter((m) => m.id === undefined);
    expect(pushes.some((m) => m.terminal)).toBe(true);
    for (const push of pushes) {
      const problem = conforms("ServerPush", push, "terminal push");
      if (problem) problems.push(problem);
    }
    await terminal("terminal.detach", { terminal_id: rootTerminal });

    await call("pane.close", { pane_id: splitPane });
    await call("workspace.close", { workspace_id: workspaceId });

    for (const { event, data } of events) {
      const envelope = conforms(
        "HerdrEventMsg",
        { connection_id: "local", event, data },
        `event ${event}`,
      );
      if (envelope) problems.push(envelope);
      const component = eventComponent(event);
      const problem = component && conforms(component, data, `event ${event}`);
      if (problem) problems.push(problem);
    }

    bridge.dispose();
    sub.close();
    adapter.close();
    expect(problems).toEqual([]);
  }, 30_000);
});
