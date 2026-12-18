import * as net from "node:net";
import { encodeFrame, FRAME_DATA, FrameDecoder } from "./wire";

const HERDR_APP_DOC_NAME = "herdr-app";

export interface FakeHerdrCoreOptions {
  version?: string;
  workspaceName?: string;
  workspaceDir?: string;
  onRpc?: (method: string, params: Record<string, unknown>) => unknown;
}

export interface FakeHerdrCoreServer {
  socketPath: string;
  calls: string[];
  connectionCount: () => number;
  close: () => Promise<void>;
}

/**
 * Minimal in-process `herdr-core` wire-protocol server for integration tests.
 * Speaks the real NDJSON `hello { framed: true }` upgrade and 9-byte framed
 * channel-0 JSON-RPC 2.0 (`hello`, `doc.get`, `doc.set`, `terminal.list`,
 * `terminal.kill`, `events.subscribe`).
 */
export async function startFakeHerdrCoreServer(
  socketPath: string,
  options: FakeHerdrCoreOptions = {},
): Promise<FakeHerdrCoreServer> {
  const version = options.version ?? "0.1.23-fake";
  const workspaceName = options.workspaceName ?? "fake-workspace";
  const workspaceDir = options.workspaceDir ?? "/tmp";
  const calls: string[] = [];
  let connections = 0;
  let docSeq = 1;
  let docData: unknown = {
    spaces: [
      {
        id: "shared-workspace",
        name: workspaceName,
        folder: workspaceDir,
        tabs: [
          {
            id: "tab-1",
            name: "shell",
            root: {
              id: "pane-1",
              type: "block",
              content: { terminal: "t-1" },
            },
          },
        ],
      },
    ],
  };
  const fakeTerminal = {
    address: "t-1",
    state: "live",
    cols: 80,
    rows: 24,
    cwd: workspaceDir,
    title: workspaceName,
    argv: ["/bin/bash"],
    labels: {},
    created_ms: 1_700_000_000_000,
    status: null,
    records: {},
    reported: false,
  };
  let nextChannel = 2;
  const openSockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    connections += 1;
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    socket.on("error", () => undefined);

    let framed = false;
    let ndjsonBuf = "";
    const decoder = new FrameDecoder();

    const writeFramedJson = (obj: unknown) => {
      const payload = Buffer.from(JSON.stringify(obj), "utf8");
      socket.write(encodeFrame(0, FRAME_DATA, payload));
    };

    const handleRpc = (msg: {
      id?: unknown;
      method?: string;
      params?: Record<string, unknown>;
    }) => {
      const method = msg.method ?? "";
      const params = msg.params ?? {};
      calls.push(method);

      const custom = options.onRpc?.(method, params);
      if (custom !== undefined) {
        if (custom instanceof Error) {
          writeFramedJson({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: custom.message },
          });
        } else {
          writeFramedJson({ jsonrpc: "2.0", id: msg.id, result: custom });
        }
        return;
      }

      let result: unknown;
      switch (method) {
        case "hello":
          result = {
            version,
            protocol: 1,
            server_id: `srv-${workspaceName}`,
            session: "test",
            framed: true,
            core: { name: "herdr-core", version },
          };
          break;
        case "server.status":
          result = {
            version,
            server_id: `srv-${workspaceName}`,
            session: "test",
            core: { name: "herdr-core", version },
          };
          break;
        case "doc.get":
          result =
            params.name === HERDR_APP_DOC_NAME
              ? { version: docSeq, value: docData }
              : { version: 0, value: null };
          break;
        case "doc.set":
          docSeq += 1;
          docData = params.value ?? params.data;
          result = { version: docSeq };
          break;
        case "terminal.list":
          result = { terminals: [fakeTerminal] };
          break;
        case "terminal.kill":
          result = { ok: true };
          break;
        case "events.subscribe": {
          const channel = nextChannel;
          nextChannel += 2;
          result = { channel, seq: 1, terminals: [fakeTerminal] };
          break;
        }
        default:
          result = {};
      }
      writeFramedJson({ jsonrpc: "2.0", id: msg.id, result });
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed) as {
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (!framed) {
        calls.push(msg.method ?? "");
        const custom = options.onRpc?.(msg.method ?? "", msg.params ?? {});
        if (custom instanceof Error) {
          socket.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32000, message: custom.message },
            })}\n`,
          );
          return;
        }
        const reply = custom ?? {
          version,
          protocol: 1,
          server_id: `srv-${workspaceName}`,
          session: "test",
          framed: true,
          core: { name: "herdr-core", version },
        };
        socket.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: reply })}\n`,
        );
        if (msg.method === "hello" && msg.params?.framed === true) {
          framed = true;
        }
        return;
      }
      handleRpc(msg);
    };

    const dispatchFramedChunk = (chunk: Buffer) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.channel === 0 && frame.kind === FRAME_DATA) {
          handleLine(Buffer.from(frame.payload).toString("utf8"));
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (!framed) {
        ndjsonBuf += chunk.toString("utf8");
        const nl = ndjsonBuf.indexOf("\n");
        if (nl < 0) return;
        const line = ndjsonBuf.slice(0, nl);
        const rest = ndjsonBuf.slice(nl + 1);
        ndjsonBuf = "";
        handleLine(line);
        if (framed && rest.length > 0) {
          dispatchFramedChunk(Buffer.from(rest, "utf8"));
        }
        return;
      }
      dispatchFramedChunk(chunk);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  return {
    socketPath,
    calls,
    connectionCount: () => connections,
    close: async () => {
      for (const s of openSockets) s.destroy();
      openSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
