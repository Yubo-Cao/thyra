import type { ServerWebSocket } from "bun";
import { expect, jest, mock, spyOn, test } from "bun:test";
import { revokeClosedWorkspace } from "../app/connections";
import { createLegacyConnectionRuntime } from "./runtime";

test("legacy runtime exposes and reports its configured connection identity", async () => {
  const events: Array<{ event: unknown; connectionId: string }> = [];
  const errors: Array<{ error: unknown; connectionId: string }> = [];
  const runtime = createLegacyConnectionRuntime({
    identity: { id: "remote-dev", label: "Remote Dev", source: "test" },
    config: {
      socketPath: "/tmp/m3-runtime-control.sock",
      clientSocketPath: "/tmp/m3-runtime-client.sock",
      sshHost: undefined,
      session: undefined,
      hasExplicitSocketPath: true,
      hasExplicitClientSocketPath: true,
    },
    safeSend: () => true,
    clientLabel: () => "browser",
    markRpcError: () => undefined,
    onEvent: (event, identity) => {
      events.push({ event, connectionId: identity.id });
    },
    onError: (error, identity) => {
      errors.push({ error, connectionId: identity.id });
    },
  });

  const event = { event: "workspace.updated", data: { workspace_id: "same" } };
  const error = new Error("downstream failed");
  runtime.herdr.emit("event", event);
  runtime.herdr.emit("error", error);

  expect(runtime.identity).toEqual({
    id: "remote-dev",
    label: "Remote Dev",
    source: "test",
  });
  expect(events).toEqual([{ event, connectionId: "remote-dev" }]);
  expect(errors).toEqual([{ error, connectionId: "remote-dev" }]);
  const stopping = runtime.stop();
  runtime.herdr.emit("event", {
    event: "pane.agent_status_changed",
    data: {
      pane_id: "w1:p1",
      workspace_id: "w1",
      agent_status: "working",
    },
  });
  await stopping;
  expect(events).toEqual([{ event, connectionId: "remote-dev" }]);
});

test("layout subscription ACK and reconnect request browser and terminal reconciliation", async () => {
  const events: unknown[] = [];
  const subscriptions: Array<{ ack: () => void; close: () => void }> = [];
  const runtime = createLegacyConnectionRuntime({
    config: {
      socketPath: "/tmp/unused-layout-contract-control.sock",
      clientSocketPath: "/tmp/unused-layout-contract-client.sock",
      hasExplicitSocketPath: true,
      hasExplicitClientSocketPath: true,
    },
    safeSend: () => true,
    clientLabel: () => "test",
    markRpcError: () => undefined,
    onEvent: (event) => events.push(event),
  });
  // No real sockets, settings-driven git operations, or pane processes.
  runtime.herdr.call = async () => ({ panes: [] });
  // A reconnect can follow a live handoff that renumbered every terminal.
  const reconciled: string[] = [];
  runtime.terminalBridge.reconcileTerminals = async (reason) => {
    reconciled.push(reason);
  };
  runtime.herdr.subscribe = (types) => {
    expect(types).toContain("layout.updated");
    let ack!: () => void;
    let close!: () => void;
    const ready = new Promise<void>((resolve) => {
      ack = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    subscriptions.push({ ack, close });
    return { ready, closed, close };
  };
  try {
    runtime.startBackground();
    expect(subscriptions).toHaveLength(1);
    expect(events).toEqual([]); // No snapshot invalidation before the ACK.
    subscriptions[0]!.ack();
    await Bun.sleep(10);
    expect(events).toEqual([{ event: "session.resync_required", data: {} }]);
    expect(reconciled).toEqual([]);
    // Subscription name is dotted; tagged event envelopes use snake_case.
    const layout = {
      event: "layout_updated",
      data: { layout: { tab_id: "tab_1" } },
    };
    runtime.herdr.emit("event", layout);
    expect(events.at(-1)).toEqual(layout);
    subscriptions[0]!.close();
    const deadline = Date.now() + 3000;
    while (subscriptions.length < 2 && Date.now() < deadline)
      await Bun.sleep(10);
    expect(subscriptions).toHaveLength(2);
    expect(events).toHaveLength(2);
    subscriptions[1]!.ack();
    await Bun.sleep(10);
    expect(events.at(-1)).toEqual({
      event: "session.resync_required",
      data: {},
    });
    expect(events).toHaveLength(3);
    expect(reconciled).toEqual(["event subscription recovered"]);
  } finally {
    await runtime.stop();
  }
});

test("exit bursts forget panes immediately and revoke an implicitly closed workspace once", async () => {
  const events: unknown[] = [];
  const closed = Promise.withResolvers<void>();
  const removeWorkspaceGrants = mock(() => ["user"]);
  const revokeWorkspaceLinks = mock(() => 1);
  const invalidate = mock(() => {});
  const runtime = createLegacyConnectionRuntime({
    config: {
      socketPath: "/tmp/unused-removal-control.sock",
      clientSocketPath: "/tmp/unused-removal-client.sock",
      hasExplicitSocketPath: true,
      hasExplicitClientSocketPath: true,
    },
    safeSend: () => true,
    clientLabel: () => "test",
    markRpcError: () => {},
    onEvent(event, identity) {
      events.push(event);
      if ((event as { event: string }).event === "workspace.closed")
        closed.resolve();
      revokeClosedWorkspace(
        event,
        identity.id,
        { removeWorkspaceGrants },
        { revokeWorkspaceLinks },
        invalidate,
      );
    },
  });
  const list = mock(async () => ({
    panes: [{ workspace_id: "w2", pane_id: "p9", terminal_id: "t9" }],
  }));
  runtime.herdr.call = list;
  const forget = spyOn(runtime.shell.state, "forget");
  const removed = spyOn(runtime.terminalBridge, "paneRemoved");
  const emit = (event: string, pane_id?: string, workspace_id = "w1") =>
    runtime.herdr.emit("event", { event, data: { pane_id, workspace_id } });
  jest.useFakeTimers();
  try {
    emit("pane_exited", "p1");
    emit("pane.exited", "p2");
    emit("pane.exited", "p3", "w2");
    expect(removed).toHaveBeenCalledWith("p1", "pane.exited", "w1");
    expect(forget).toHaveBeenCalledWith("p1");
    expect(forget).toHaveBeenCalledTimes(3);
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(list).toHaveBeenCalledTimes(1);
    await closed.promise;
    jest.advanceTimersByTime(50);
    expect(list).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toEqual({
      event: "workspace.closed",
      data: { workspace_id: "w1" },
    });
    emit("workspace_closed");
    emit("workspace.closed");
    expect(events).toHaveLength(4);
    expect(removeWorkspaceGrants).toHaveBeenCalledWith(
      runtime.identity.id,
      "w1",
    );
    expect(revokeWorkspaceLinks).toHaveBeenCalledWith(
      runtime.identity.id,
      "w1",
    );
    expect(removeWorkspaceGrants).toHaveBeenCalledTimes(1);
    expect(revokeWorkspaceLinks).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(5000);
    for (const name of [
      "tab_closed",
      "tab.closed",
      "pane_closed",
      "pane.closed",
      "workspace_closed",
    ])
      emit(name);
    expect(removed).toHaveBeenCalledTimes(8);
    expect(invalidate).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
    await runtime.stop();
  }
});

test("partial pane rows protect only the identities they name", async () => {
  const events: unknown[] = [];
  const closures: unknown[] = [];
  const runtime = createLegacyConnectionRuntime({
    config: {
      socketPath: "/tmp/unused-partial-control.sock",
      clientSocketPath: "/tmp/unused-partial-client.sock",
      hasExplicitSocketPath: true,
      hasExplicitClientSocketPath: true,
    },
    safeSend: (_, payload) => {
      const { terminal_closed } = JSON.parse(payload);
      if (terminal_closed) closures.push(terminal_closed);
      return true;
    },
    clientLabel: () => "test",
    markRpcError: () => {},
    onEvent: (event) => events.push(event),
  });
  runtime.herdr.call = async () => ({
    panes: [
      null,
      {},
      { workspace_id: "w2", pane_id: "p2", terminal_id: 3 },
      { workspace_id: "w3", pane_id: "", terminal_id: "t3" },
      { workspace_id: "w4", pane_id: "p4", terminal_id: "new" },
    ],
  });
  try {
    for (const id of [1, 2, 3, 4])
      await runtime.terminalBridge.handleTerminalRpc(
        {} as ServerWebSocket<unknown>,
        String(id),
        "terminal.attach",
        {
          terminal_id: "t" + id,
          pane_id: "p" + id,
          preserve_size: true,
        },
      );
    expect(closures).toEqual([
      { terminal_id: "t1", pane_id: "p1", reason: "terminal_gone" },
      {
        terminal_id: "t4",
        pane_id: "p4",
        reason: "terminal_replaced",
        replacement_terminal_id: "new",
      },
    ]);
    for (const workspace of ["w1", "w2", "w3", "w4"])
      runtime.terminalBridge.paneRemoved("old", "pane.exited", workspace);
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(events).toEqual([
      { event: "workspace.closed", data: { workspace_id: "w1" } },
    ]);
  } finally {
    await runtime.stop();
  }
});
