import { expect, jest, mock, spyOn, test } from "bun:test";
import { revokeClosedWorkspace } from "../app/connections";
import { createLegacyConnectionRuntime } from "./runtime";

test("runtime exposes and reports its configured connection identity", async () => {
  const events: Array<{ event: unknown; connectionId: string }> = [];
  const errors: Array<{ error: unknown; connectionId: string }> = [];
  const runtime = createLegacyConnectionRuntime({
    identity: { id: "remote-dev", label: "Remote Dev", source: "test" },
    config: {
      target: { kind: "socket", socketPath: "/tmp/m3-runtime-hc.sock" },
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
      pane_id: "t-1",
      workspace_id: "w1",
      agent_status: "working",
    },
  });
  await stopping;
  expect(events).toEqual([{ event, connectionId: "remote-dev" }]);
});

test("event subscription ready and reconnect request browser resync", async () => {
  const events: unknown[] = [];
  const subscriptions: Array<{ ack: () => void; close: () => void }> = [];
  const runtime = createLegacyConnectionRuntime({
    config: {
      target: { kind: "socket", socketPath: "/tmp/unused-hc-sub.sock" },
    },
    safeSend: () => true,
    clientLabel: () => "test",
    markRpcError: () => undefined,
    onEvent: (event) => events.push(event),
  });
  runtime.herdr.call = async () => ({ panes: [] });
  runtime.herdr.subscribe = () => {
    let ack!: () => void;
    const ready = new Promise<{ close: () => void }>((resolve) => {
      ack = () =>
        resolve({
          close: () => {
            runtime.herdr.emit("subscription-closed");
          },
        });
    });
    subscriptions.push({
      ack,
      close: () => runtime.herdr.emit("subscription-closed"),
    });
    return ready;
  };
  try {
    runtime.startBackground();
    expect(subscriptions).toHaveLength(1);
    expect(events).toEqual([]);
    subscriptions[0]!.ack();
    await Bun.sleep(10);
    expect(events).toEqual([{ event: "session.resync_required", data: {} }]);
    const layout = {
      event: "layout.updated",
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
  } finally {
    await runtime.stop();
  }
});

test("exit bursts forget panes immediately and deduplicate workspace closures", async () => {
  const events: unknown[] = [];
  const removeWorkspaceGrants = mock(() => ["user"]);
  const revokeWorkspaceLinks = mock(() => 1);
  const invalidate = mock(() => {});
  const runtime = createLegacyConnectionRuntime({
    config: {
      target: { kind: "socket", socketPath: "/tmp/unused-removal-hc.sock" },
    },
    safeSend: () => true,
    clientLabel: () => "test",
    markRpcError: () => {},
    onEvent(event, identity) {
      events.push(event);
      revokeClosedWorkspace(
        event,
        identity.id,
        { removeWorkspaceGrants },
        { revokeWorkspaceLinks },
        invalidate,
      );
    },
  });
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

    emit("workspace_closed", undefined, "w1");
    emit("workspace.closed", undefined, "w1");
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
      emit(name, undefined, "w1");
    expect(removed).toHaveBeenCalledTimes(9);
    expect(invalidate).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
    await runtime.stop();
  }
});
