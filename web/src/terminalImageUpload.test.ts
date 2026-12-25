import { AGENT_PROMPT_IMAGE_MAX_BYTES } from "../../shared/agentSession";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ConnectionClient } from "./api";
import { uploadPaneImage, uploadTerminalImage } from "./terminalImageUpload";

const originalFetch = globalThis.fetch;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const client = {
  connectionId: "conn-a",
  generation: 1,
  serverRuntimeGeneration: 3,
  call: async () => undefined,
  isCurrent: () => true,
  acceptsServerGeneration: () => true,
} satisfies ConnectionClient;
const image = new File(["image"], "image.png", { type: "image/png" });

beforeEach(() => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { origin: "https://thyra.example" } },
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow) {
    Object.defineProperty(globalThis, "window", originalWindow);
  } else {
    delete (globalThis as { window?: unknown }).window;
  }
});

test("pane uploads send bytes to the chosen pane and quote the returned path", async () => {
  const target: ConnectionClient = {
    ...client,
    async call(method, params) {
      expect(method).toBe("pane.attach_image");
      expect(params).toEqual({ pane_id: "w:p", image_base64: btoa("image") });
      return { path: "/tmp/My photo.png" };
    },
  };
  expect(await uploadPaneImage(target, "w:p", image)).toBe(
    "'/tmp/My photo.png'",
  );
});

test("ordinary screenshots leave the ordered terminal channel free", async () => {
  const file = new File([new Uint8Array(64 * 1024)], "shot.png", {
    type: "image/png",
  });
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    expect(url.searchParams.get("connection_generation")).toBe("3");
    expect(init.body).toBe(file);
    return Response.json({ path: "/tmp/a b.png" });
  }) as unknown as typeof fetch;
  expect(await uploadPaneImage(client, "w:p", file)).toBe("'/tmp/a b.png'");
});

test("large pane pastes keep the original image on the HTTP upload path", async () => {
  const file = new File(
    [new Uint8Array(AGENT_PROMPT_IMAGE_MAX_BYTES + 1)],
    "retina.png",
    { type: "image/png" },
  );
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    expect(url.pathname).toBe("/api/connections/conn-a/upload-image");
    expect(init.body).toBe(file);
    return Response.json({ path: "/tmp/retina.png" });
  }) as unknown as typeof fetch;
  expect(await uploadPaneImage(client, "w:p", file)).toBe("/tmp/retina.png");
});

describe("terminal image upload responses", () => {
  test("returns a validated path", async () => {
    globalThis.fetch = (async () =>
      Response.json({ path: "/tmp/image.png" })) as unknown as typeof fetch;

    await expect(uploadTerminalImage(client, image)).resolves.toBe(
      "/tmp/image.png",
    );
  });

  test("rejects malformed JSON instead of silently continuing", async () => {
    globalThis.fetch = (async () =>
      new Response("{", {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    await expect(uploadTerminalImage(client, image)).rejects.toThrow();
  });

  test("surfaces non-JSON HTTP error bodies", async () => {
    globalThis.fetch = (async () =>
      new Response("proxy authentication required", {
        status: 407,
        statusText: "Proxy Authentication Required",
      })) as unknown as typeof fetch;

    await expect(uploadTerminalImage(client, image)).rejects.toThrow(
      "proxy authentication required",
    );
  });

  test("uses structured errors from failed JSON responses", async () => {
    globalThis.fetch = (async () =>
      Response.json(
        { error: "image is too large" },
        { status: 413, statusText: "Payload Too Large" },
      )) as unknown as typeof fetch;

    await expect(uploadTerminalImage(client, image)).rejects.toThrow(
      "image is too large",
    );
  });

  test("rejects successful responses without a path", async () => {
    globalThis.fetch = (async () =>
      Response.json({})) as unknown as typeof fetch;

    await expect(uploadTerminalImage(client, image)).rejects.toThrow(
      "image upload response did not include a path",
    );
  });

  test("Round 6 P2 #2: allowBackgroundCompletion preserves successful HTTP upload across connection switch", async () => {
    let current = true;
    const switchingClient = {
      ...client,
      isCurrent: () => current,
    } satisfies ConnectionClient;
    let resolveResponse!: (res: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((r) => {
        resolveResponse = r;
      })) as unknown as typeof fetch;

    const persistentUpload = uploadTerminalImage(switchingClient, image, {
      allowBackgroundCompletion: true,
    });
    current = false;
    resolveResponse(Response.json({ path: "/tmp/persisted.png" }));
    await expect(persistentUpload).resolves.toBe("/tmp/persisted.png");

    // Without allowBackgroundCompletion, switching mid-flight still rejects.
    current = true;
    const ephemeralUpload = uploadTerminalImage(switchingClient, image);
    current = false;
    resolveResponse(Response.json({ path: "/tmp/ephemeral.png" }));
    await expect(ephemeralUpload).rejects.toThrow(
      "connection changed during upload",
    );
  });
});
