import { describe, expect, jest, mock, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import {
  bindTaskNotificationActivation,
  isTaskNotificationTarget,
  listenForTaskNotificationActivation,
  prepareTaskNotifications,
  showTaskNotification,
  TASK_NOTIFICATION_ACTIVATE_EVENT,
} from "./taskNotifications";
import { __storeTesting, store } from "./store";
import { emptyServerSessionState } from "./store/core";
import { bridge, type ConnectionClient } from "./api";
import { setPaneWatched } from "./paneWatch";

const origin = "https://thyra.example";
const target = {
  connectionId: "alpha",
  runtimeGeneration: 1,
  workspaceId: "w1",
  paneId: "p1",
};

async function withBrowser(
  overrides: Record<string, unknown>,
  run: () => Promise<void>,
) {
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const previousState = store.get();
  const defaults = {
    window: { location: new URL(origin), Notification: {} },
    navigator: {},
    localStorage: { setItem() {} },
    Notification: class {
      static permission = "granted";
      constructor() {
        throw new TypeError(
          "Use ServiceWorkerRegistration.showNotification instead.",
        );
      }
    },
  };
  for (const [key, value] of Object.entries({ ...defaults, ...overrides })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  try {
    await run();
  } finally {
    __storeTesting.replaceState(previousState);
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

function registration() {
  return {
    active: { scriptURL: origin + "/task-notifications-sw.js" },
    showNotification: mock(async () => {}),
  };
}

describe("task notification transport", () => {
  test("uses an active worker when the mobile page constructor throws", async () => {
    const active = registration();
    const register = mock();
    await withBrowser(
      {
        navigator: {
          serviceWorker: { getRegistration: async () => active, register },
        },
      },
      async () => {
        await showTaskNotification(
          "Completed",
          { body: "Agent", tag: "task" },
          target,
          () => true,
        );
        expect(register).not.toHaveBeenCalled();
        expect(active.showNotification).toHaveBeenCalledWith("Completed", {
          icon: "/thyra-icon-192.png",
          badge: "/thyra-badge-96.png",
          renotify: true,
          timestamp: expect.any(Number),
          body: "Agent",
          tag: "task",
          data: { type: TASK_NOTIFICATION_ACTIVATE_EVENT, target },
        });
      },
    );
  });

  test("registers and waits for activation, then drops a canceled delivery", async () => {
    const active = registration();
    const pending = { ...active, active: null as typeof active.active | null };
    const ready = Promise.withResolvers<void>();
    const register = mock(async () => pending);
    const serviceWorker = {
      getRegistration: async () => undefined,
      register,
      ready: ready.promise,
    };
    await withBrowser({ navigator: { serviceWorker } }, async () => {
      const showing = showTaskNotification(
        "Completed",
        {},
        target,
        () => false,
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(active.showNotification).not.toHaveBeenCalled();
      expect(register).toHaveBeenCalledWith("/task-notifications-sw.js", {
        updateViaCache: "none",
      });
      pending.active = active.active;
      ready.resolve();
      await showing;
      expect(active.showNotification).not.toHaveBeenCalled();
    });
  });

  test("keeps the page notification fallback and its click handler", async () => {
    const notification = { close() {}, onclick: null };
    const Notification = mock(function () {
      return notification;
    });
    await withBrowser({ Notification }, async () => {
      await showTaskNotification(
        "Completed",
        { body: "Agent", tag: "task" },
        target,
        () => true,
      );
      expect(Notification).toHaveBeenCalledWith("Completed", {
        icon: "/thyra-icon-192.png",
        badge: "/thyra-badge-96.png",
        renotify: true,
        timestamp: expect.any(Number),
        body: "Agent",
        tag: "task",
      });
      expect(typeof notification.onclick).toBe("function");
    });
  });

  test("bounds unavailable worker activation and reports registration errors", async () => {
    jest.useFakeTimers();
    try {
      await withBrowser(
        {
          navigator: {
            serviceWorker: { getRegistration: () => new Promise(() => {}) },
          },
        },
        async () => {
          const preparing = prepareTaskNotifications().catch((error) => error);
          jest.advanceTimersByTime(10_000);
          expect((await preparing).message).toContain("did not become ready");
        },
      );
    } finally {
      jest.useRealTimers();
    }
    await withBrowser(
      {
        navigator: {
          serviceWorker: {
            getRegistration: async () => {
              throw new Error("Worker blocked");
            },
          },
        },
      },
      async () => {
        await expect(prepareTaskNotifications()).rejects.toThrow(
          "Worker blocked",
        );
      },
    );
  });

  test("does not hide showNotification rejection", async () => {
    const active = {
      ...registration(),
      showNotification: async () => {
        throw new Error("Delivery denied");
      },
    };
    await withBrowser(
      { navigator: { serviceWorker: { getRegistration: async () => active } } },
      async () => {
        await expect(
          showTaskNotification("Completed", {}, target, () => true),
        ).rejects.toThrow("Delivery denied");
      },
    );
  });

  test("keeps a failed transport disabled and explains the failure", async () => {
    await withBrowser(
      {
        navigator: {
          serviceWorker: {
            getRegistration: async () => {
              throw new Error("Worker blocked");
            },
          },
        },
      },
      async () => {
        await store.setTaskNotificationsEnabled(true);
        expect(store.get().taskNotificationsEnabled).toBe(false);
        expect(store.get().notice).toMatchObject({
          kind: "error",
          message: "Task notifications are unavailable",
          detail: "Worker blocked",
        });
      },
    );
  });

  test.each([
    ["done", "local", true, true],
    ["blocked", "local", true, true],
    ["done", "push", true, false],
    ["blocked", "push", true, false],
    ["done", "local", false, false],
    ["blocked", "local", false, false],
  ] as const)(
    "task %s via %s respects preference %s and reports local failure %s",
    async (status, transport, enabled, fails) => {
      const active = {
        ...registration(),
        showNotification: async () => {
          throw new Error("Delivery denied");
        },
      };
      await withBrowser(
        {
          navigator: { serviceWorker: { getRegistration: async () => active } },
        },
        async () => {
          const previousConnection = bridge.connection;
          const pane = {
            pane_id: "p1",
            workspace_id: "w1",
            terminal_id: "t1",
            tab_id: "tab1",
            focused: false,
            agent: "Agent",
            agent_status: "working",
            revision: 1,
          };
          bridge.connection = (() =>
            ({
              connectionId: "alpha",
              generation: 10,
              isCurrent: () => true,
              call: async (method: string) =>
                method === "pane.list" ? { panes: [{ ...pane }] } : {},
            }) as ConnectionClient) as typeof bridge.connection;
          __storeTesting.replaceState({
            ...store.get(),
            ...emptyServerSessionState(1),
            status: "connected",
            connectionPaused: false,
            activeConnectionId: "alpha",
            connectionGeneration: 10,
            connections: [
              {
                id: "alpha",
                label: "Alpha",
                source: "test",
                is_default: true,
                state: "ready",
                generation: 1,
              },
            ],
            taskNotificationsEnabled: true,
            taskNotificationTransport: transport,
            taskNotificationPreferences: {
              completed: status === "done" ? enabled : true,
              blocked: status === "blocked" ? enabled : true,
            },
            taskNotificationPermission: "granted",
          });
          const failed = Promise.withResolvers<void>();
          const unsubscribe = store.subscribe(() => {
            if (
              store.get().notice?.message ===
              "Task notifications are unavailable"
            )
              failed.resolve();
          });
          try {
            await store.refresh();
            pane.agent_status = status;
            await store.refresh();
            if (fails) {
              await failed.promise;
              expect(store.get().taskNotificationsEnabled).toBe(false);
              expect(store.get().notice).toMatchObject({
                kind: "error",
                detail: "Delivery denied",
              });
            } else {
              for (let index = 0; index < 10; index++) await Promise.resolve();
              expect(store.get().taskNotificationsEnabled).toBe(true);
              expect(store.get().notice?.kind).not.toBe("error");
            }
          } finally {
            unsubscribe();
            bridge.connection = previousConnection;
          }
        },
      );
    },
  );

  test("a watched pane chimes and toasts with notifications off", async () => {
    const tones: number[] = [];
    class FakeAudioContext {
      state = "running";
      currentTime = 0;
      destination = {};
      async resume() {}
      createGain() {
        const ramp = () => {};
        return {
          gain: {
            setValueAtTime: ramp,
            exponentialRampToValueAtTime: ramp,
          },
          connect: (next: unknown) => next,
        };
      }
      createOscillator() {
        const tone = {
          type: "",
          frequency: { value: 0 },
          connect: (next: unknown) => next,
          start: () => tones.push(tone.frequency.value),
          stop() {},
        };
        return tone;
      }
    }
    await withBrowser({ AudioContext: FakeAudioContext }, async () => {
      const previousConnection = bridge.connection;
      const pane = {
        pane_id: "p-watched",
        workspace_id: "w1",
        terminal_id: "t1",
        tab_id: "tab1",
        focused: false,
        agent: "Agent",
        agent_status: "working",
        revision: 1,
      };
      bridge.connection = (() =>
        ({
          connectionId: "alpha",
          generation: 10,
          isCurrent: () => true,
          call: async (method: string) =>
            method === "pane.list" ? { panes: [{ ...pane }] } : {},
        }) as ConnectionClient) as typeof bridge.connection;
      __storeTesting.replaceState({
        ...store.get(),
        ...emptyServerSessionState(1),
        status: "connected",
        connectionPaused: false,
        activeConnectionId: "alpha",
        connectionGeneration: 10,
        connections: [
          {
            id: "alpha",
            label: "Alpha",
            source: "test",
            is_default: true,
            state: "ready",
            generation: 1,
          },
        ],
        notice: null,
        taskNotificationsEnabled: false,
      });
      setPaneWatched("alpha", "p-watched", true);
      try {
        await store.refresh();
        pane.agent_status = "done";
        await store.refresh();
        for (let index = 0; index < 10; index++) await Promise.resolve();
        expect(tones).toEqual([660, 990]);
        expect(store.get().notice).toMatchObject({
          kind: "success",
          message: "Task completed",
        });
      } finally {
        setPaneWatched("alpha", "p-watched", false);
        bridge.connection = previousConnection;
      }
    });
  });

  test("requests permission in the gesture and cannot re-enable after a later disable", async () => {
    const permission = Promise.withResolvers<NotificationPermission>();
    const requestPermission = mock(() => permission.promise);
    await withBrowser(
      { Notification: { permission: "default", requestPermission } },
      async () => {
        const enabling = store.setTaskNotificationsEnabled(true);
        expect(requestPermission).toHaveBeenCalledTimes(1);
        await store.setTaskNotificationsEnabled(false);
        permission.resolve("granted");
        await enabling;
        expect(store.get().taskNotificationsEnabled).toBe(false);
      },
    );
  });

  test("validates worker messages, consumes launch fragments and removes listeners", async () => {
    const serviceWorker = new EventTarget();
    const activate = mock();
    const replaceState = mock();
    const location = new URL(
      origin + "/#thyra-task=" + encodeURIComponent(JSON.stringify(target)),
    );
    await withBrowser(
      {
        navigator: { serviceWorker },
        window: { location, history: { replaceState, state: { scroll: 10 } } },
      },
      async () => {
        const stop = listenForTaskNotificationActivation(activate);
        expect(activate).toHaveBeenCalledWith(target);
        expect(replaceState).toHaveBeenCalledWith({ scroll: 10 }, "", "/");
        activate.mockClear();
        const message = (messageOrigin: string, value: unknown) =>
          new MessageEvent("message", {
            origin: messageOrigin,
            data: { type: TASK_NOTIFICATION_ACTIVATE_EVENT, target: value },
          });
        serviceWorker.dispatchEvent(message("https://other.example", target));
        serviceWorker.dispatchEvent(
          message(origin, { ...target, runtimeGeneration: -1 }),
        );
        expect(activate).not.toHaveBeenCalled();
        serviceWorker.dispatchEvent(message(origin, target));
        expect(activate).toHaveBeenCalledTimes(1);
        stop();
        serviceWorker.dispatchEvent(message(origin, target));
        expect(activate).toHaveBeenCalledTimes(1);
      },
    );
  });
});

describe("notification service worker clicks", () => {
  test("push displays a visible notification with no open page, including malformed payloads", async () => {
    const listeners: Record<string, (event: any) => void> = {};
    const showNotification = mock(async () => {});
    runInNewContext(
      await readFile(
        new URL("../public/task-notifications-sw.js", import.meta.url),
        "utf8",
      ),
      {
        URL,
        self: {
          addEventListener: (name: string, handler: (event: any) => void) => {
            listeners[name] = handler;
          },
          registration: { showNotification },
        },
      },
    );
    let pending: Promise<void> | undefined;
    const message = {
      title: "Thyra agent needs input",
      body: "Example agent",
      tag: "task",
      target,
    };
    listeners.push({
      data: { json: () => message },
      waitUntil: (value: Promise<void>) => {
        pending = value;
      },
    });
    await pending;
    expect(showNotification).toHaveBeenCalledWith(message.title, {
      icon: "/thyra-icon-192.png",
      badge: "/thyra-badge-96.png",
      renotify: true,
      timestamp: expect.any(Number),
      body: message.body,
      tag: message.tag,
      data: { type: TASK_NOTIFICATION_ACTIVATE_EVENT, target },
    });
    listeners.push({
      data: {
        json: () => {
          throw new Error("Invalid JSON");
        },
      },
      waitUntil: (value: Promise<void>) => {
        pending = value;
      },
    });
    await pending;
    expect(showNotification.mock.calls.slice(-1)[0]).toMatchObject([
      "Thyra agent update",
      { data: null },
    ]);
  });
  test("registers a replaced push subscription with the stored preferences", async () => {
    const listeners: Record<string, (event: any) => void> = {};
    const requests: { method: string; body: unknown }[] = [];
    const preferences = { completed: true, blocked: false };
    const fresh = { toJSON: () => ({ endpoint: "https://push.example/new" }) };
    runInNewContext(
      await readFile(
        new URL("../public/task-notifications-sw.js", import.meta.url),
        "utf8",
      ),
      {
        URL,
        caches: {
          open: async () => ({
            match: async () => new Response(JSON.stringify(preferences)),
          }),
        },
        fetch: async (_url: string, init: RequestInit) => {
          requests.push({
            method: init.method ?? "GET",
            body: JSON.parse(String(init.body)),
          });
          return new Response("{}");
        },
        self: {
          addEventListener: (name: string, handler: (event: any) => void) => {
            listeners[name] = handler;
          },
          registration: { pushManager: { getSubscription: async () => null } },
        },
      },
    );
    let pending: Promise<void> | undefined;
    listeners.pushsubscriptionchange({
      oldSubscription: { endpoint: "https://push.example/old" },
      newSubscription: fresh,
      waitUntil: (value: Promise<void>) => {
        pending = value;
      },
    });
    await pending;
    expect(requests).toEqual([
      { method: "DELETE", body: { endpoint: "https://push.example/old" } },
      {
        method: "POST",
        body: {
          subscription: { endpoint: "https://push.example/new" },
          preferences,
        },
      },
    ]);
  });

  test("focuses an app window or opens a same-origin pane link", async () => {
    const listeners: Record<string, (event: any) => void> = {};
    const postMessage = mock();
    const focus = mock(async () => {
      throw new Error("Focus denied");
    });
    let windows: any[] = [
      { url: origin + "/login", focus: mock() },
      { url: origin + "/", focus, postMessage },
    ];
    const openWindow = mock(async () => {});
    runInNewContext(
      await readFile(
        new URL("../public/task-notifications-sw.js", import.meta.url),
        "utf8",
      ),
      {
        URL,
        self: {
          location: { origin },
          addEventListener: (name: string, handler: (event: any) => void) => {
            listeners[name] = handler;
          },
          clients: { matchAll: async () => windows, openWindow },
        },
      },
    );
    expect(Object.keys(listeners).sort()).toEqual([
      "activate",
      "fetch",
      "install",
      "message",
      "notificationclick",
      "push",
      "pushsubscriptionchange",
    ]);
    const close = mock();
    let pending: Promise<void> | undefined;
    const event = {
      notification: {
        close,
        data: { type: TASK_NOTIFICATION_ACTIVATE_EVENT, target },
      },
      waitUntil: (promise: Promise<void>) => {
        pending = promise;
      },
    };
    listeners.notificationclick(event);
    await pending;
    expect(close).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(event.notification.data);
    expect(openWindow).not.toHaveBeenCalled();
    windows = [{ url: "https://other.example/", focus: mock() }];
    listeners.notificationclick(event);
    await pending;
    expect(openWindow).toHaveBeenCalledWith(
      origin + "/#thyra-task=" + encodeURIComponent(JSON.stringify(target)),
    );
    listeners.notificationclick({
      ...event,
      notification: { close, data: { type: "thyra:open-inbox" } },
    });
    await pending;
    expect(openWindow).toHaveBeenCalledWith(origin + "/#thyra-inbox");
  });
  test("loads the app in a settings window and opens the installed origin", async () => {
    const listeners: Record<string, (event: any) => void> = {};
    const link = "/#thyra-task=" + encodeURIComponent(JSON.stringify(target));
    const focus = mock(async () => {});
    const navigate = mock(async () => ({ focus }));
    let windows: any[] = [
      { url: origin + "/", focused: false, focus: mock(), postMessage: mock() },
      { url: origin + "/admin", focused: true, navigate },
    ];
    const openWindow = mock(async () => {});
    runInNewContext(
      await readFile(
        new URL("../public/task-notifications-sw.js", import.meta.url),
        "utf8",
      ),
      {
        URL,
        self: {
          location: { origin },
          addEventListener: (name: string, handler: (event: any) => void) => {
            listeners[name] = handler;
          },
          clients: { matchAll: async () => windows, openWindow },
        },
      },
    );
    let pending: Promise<void> | undefined;
    const click = (data: unknown) => {
      listeners.notificationclick({
        notification: { close: () => {}, data },
        waitUntil: (promise: Promise<void>) => {
          pending = promise;
        },
      });
      return pending;
    };
    await click({ type: TASK_NOTIFICATION_ACTIVATE_EVENT, target });
    expect(navigate).toHaveBeenCalledWith(origin + link);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(openWindow).not.toHaveBeenCalled();
    windows = [];
    await click({
      type: TASK_NOTIFICATION_ACTIVATE_EVENT,
      target,
      launchOrigin: "https://public.example",
    });
    expect(openWindow).toHaveBeenLastCalledWith(
      "https://public.example" + link,
    );
    await click({
      type: TASK_NOTIFICATION_ACTIVATE_EVENT,
      target,
      launchOrigin: "javascript:alert(1)",
    });
    expect(openWindow).toHaveBeenLastCalledWith(origin + link);
  });
});

describe("task notification activation", () => {
  test("closes the system notification, focuses the window, and dispatches its pane target", () => {
    const calls: string[] = [];
    const targets: Array<{
      connectionId: string;
      runtimeGeneration: number;
      workspaceId: string;
      paneId: string;
    }> = [];
    const notification = {
      onclick: null as ((event: Event) => void) | null,
      close: () => calls.push("close"),
    };

    bindTaskNotificationActivation(
      notification,
      {
        connectionId: "alpha",
        runtimeGeneration: 1,
        workspaceId: "w1",
        paneId: "p2",
      },
      (target) => {
        calls.push("activate");
        targets.push(target);
      },
      () => calls.push("focus"),
    );
    notification.onclick?.(new Event("click"));

    expect(calls).toEqual(["close", "focus", "activate"]);
    expect(targets).toEqual([
      {
        connectionId: "alpha",
        runtimeGeneration: 1,
        workspaceId: "w1",
        paneId: "p2",
      },
    ]);
  });

  test("still dispatches navigation when browser window focus is denied", () => {
    let activated = false;
    const notification = {
      onclick: null as ((event: Event) => void) | null,
      close: () => undefined,
    };

    bindTaskNotificationActivation(
      notification,
      {
        connectionId: "alpha",
        runtimeGeneration: 1,
        workspaceId: "w1",
        paneId: "p2",
      },
      () => {
        activated = true;
      },
      () => {
        throw new Error("focus denied");
      },
    );

    expect(() => notification.onclick?.(new Event("click"))).not.toThrow();
    expect(activated).toBe(true);
  });

  test("rejects malformed notification targets", () => {
    expect(isTaskNotificationTarget(null)).toBe(false);
    expect(isTaskNotificationTarget({ workspaceId: "w1" })).toBe(false);
    expect(isTaskNotificationTarget({ workspaceId: "", paneId: "p2" })).toBe(
      false,
    );
    expect(
      isTaskNotificationTarget({
        connectionId: "alpha",
        runtimeGeneration: 1,
        workspaceId: "w1",
        paneId: "p2",
      }),
    ).toBe(true);
  });
});
