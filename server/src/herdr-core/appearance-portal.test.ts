import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPEARANCE_PORTAL_LABEL,
  buildDbusMessage,
  createAppearancePortal,
  grokUsesTerminalTheme,
  parseDbusMessage,
  type ParsedDbusMessage,
} from "./appearance-portal";

function dbusString(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  const buf = Buffer.alloc(4 + bytes.length + 1);
  buf.writeUInt32LE(bytes.length, 0);
  bytes.copy(buf, 4);
  return buf;
}

function dbusTwoStrings(a: string, b: string): Buffer {
  const ba = dbusString(a);
  const pad = (4 - (ba.length % 4)) % 4;
  return Buffer.concat([ba, Buffer.alloc(pad), dbusString(b)]);
}

function connectDbus(socketPath: string) {
  let buf = Buffer.alloc(0);
  const lines: string[] = [];
  const messages: ParsedDbusMessage[] = [];
  let inDbus = false;
  let sock!: Awaited<ReturnType<typeof Bun.connect>>;

  const ready = Bun.connect({
    unix: socketPath,
    socket: {
      open(s) {
        sock = s;
      },
      data(_s, chunk) {
        buf = Buffer.concat([buf, Buffer.from(chunk)]);
        while (!inDbus) {
          const idx = buf.indexOf("\r\n");
          if (idx === -1) return;
          lines.push(buf.toString("ascii", 0, idx));
          buf = buf.subarray(idx + 2);
        }
        while (inDbus && buf.length > 0) {
          const parsed = parseDbusMessage(buf);
          if (!parsed) break;
          buf = buf.subarray(parsed.consumed);
          messages.push(parsed.msg);
        }
      },
      close() {},
      error() {},
    },
  });

  async function waitFor<T>(
    label: string,
    pick: () => T | undefined,
    ms = 2000,
  ): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const found = pick();
      if (found !== undefined) return found;
      await Bun.sleep(10);
    }
    throw new Error(`timeout waiting for ${label}`);
  }

  return {
    async handshake() {
      await ready;
      const uidHex = Buffer.from(
        String(process.getuid?.() ?? 0),
        "ascii",
      ).toString("hex");
      sock.write(`\0AUTH EXTERNAL ${uidHex}\r\n`);
      const ok = await waitFor("SASL OK", () => lines.shift());
      expect(ok.startsWith("OK ")).toBe(true);
      sock.write("NEGOTIATE_UNIX_FD\r\n");
      const neg = await waitFor("NEGOTIATE reply", () => lines.shift());
      expect(neg).toBe("ERROR");
      inDbus = true;
      sock.write("BEGIN\r\n");
    },
    send(msg: Buffer) {
      sock.write(msg);
    },
    waitMessage(
      label: string,
      pred: (m: ParsedDbusMessage) => boolean,
    ): Promise<ParsedDbusMessage> {
      return waitFor(label, () => {
        const idx = messages.findIndex(pred);
        if (idx === -1) return undefined;
        return messages.splice(idx, 1)[0];
      });
    },
    close() {
      sock?.end();
    },
  };
}

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("appearance portal", () => {
  test("serves Read/ReadOne, subscribes via AddMatch, and pushes SettingChanged live", async () => {
    const dir = tempDir("thyra-portal-");
    const portal = createAppearancePortal({
      dir,
      upstreamAddress: "",
      forceEnable: true,
      env: { GROK_HOME: join(dir, "empty-grok") },
    });
    try {
      const prep = portal.prepareLaunch("light");
      expect(prep).not.toBeNull();
      expect(prep!.labels[APPEARANCE_PORTAL_LABEL]).toBe(prep!.token);
      expect(prep!.env.GROK_THEME).toBe("auto");
      expect(prep!.env.DBUS_SESSION_BUS_ADDRESS).toBe(
        `unix:path=${prep!.socketPath}`,
      );
      portal.bindTerminal("t1", prep!.token);

      const client = connectDbus(prep!.socketPath);
      try {
        await client.handshake();

        // Hello
        client.send(
          buildDbusMessage({
            type: 1,
            serial: 1,
            path: "/org/freedesktop/DBus",
            iface: "org.freedesktop.DBus",
            member: "Hello",
            destination: "org.freedesktop.DBus",
          }),
        );
        const helloReply = await client.waitMessage(
          "Hello reply",
          (m) => m.type === 2 && m.replySerial === 1,
        );
        expect(helloReply.signature).toBe("s");

        // Read("org.freedesktop.appearance", "color-scheme") -> nested v(v(u(2)))
        client.send(
          buildDbusMessage({
            type: 1,
            serial: 2,
            path: "/org/freedesktop/portal/desktop",
            iface: "org.freedesktop.portal.Settings",
            member: "Read",
            destination: "org.freedesktop.portal.Desktop",
            signature: "ss",
            body: dbusTwoStrings("org.freedesktop.appearance", "color-scheme"),
          }),
        );
        const readReply = await client.waitMessage(
          "Read reply",
          (m) => m.type === 2 && m.replySerial === 2,
        );
        expect(readReply.signature).toBe("v");
        // Nested variant v(v(u(2))): [1,'v',0, 1,'u',0, 0,0, 2,0,0,0]
        expect(readReply.body.readUInt32LE(8)).toBe(2);

        // AddMatch subscribes to SettingChanged
        expect(portal.hasSubscriber("t1")).toBe(false);
        client.send(
          buildDbusMessage({
            type: 1,
            serial: 3,
            path: "/org/freedesktop/DBus",
            iface: "org.freedesktop.DBus",
            member: "AddMatch",
            destination: "org.freedesktop.DBus",
            signature: "s",
            body: dbusString(
              "type='signal',interface='org.freedesktop.portal.Settings',member='SettingChanged'",
            ),
          }),
        );
        await client.waitMessage(
          "AddMatch reply",
          (m) => m.type === 2 && m.replySerial === 3,
        );
        expect(portal.hasSubscriber("t1")).toBe(true);

        // Push dark -> SettingChanged signal with scheme=1
        expect(portal.setAppearance("t1", "dark")).toBe(true);
        const sigDark = await client.waitMessage(
          "SettingChanged dark",
          (m) => m.type === 4 && m.member === "SettingChanged",
        );
        expect(sigDark.signature).toBe("ssv");
        expect(sigDark.body.readUInt32LE(sigDark.body.length - 4)).toBe(1);

        // ReadOne returns single variant v(u(1))
        client.send(
          buildDbusMessage({
            type: 1,
            serial: 4,
            path: "/org/freedesktop/portal/desktop",
            iface: "org.freedesktop.portal.Settings",
            member: "ReadOne",
            destination: "org.freedesktop.portal.Desktop",
            signature: "ss",
            body: dbusTwoStrings("org.freedesktop.appearance", "color-scheme"),
          }),
        );
        const readOneReply = await client.waitMessage(
          "ReadOne reply",
          (m) => m.type === 2 && m.replySerial === 4,
        );
        expect(readOneReply.body.readUInt32LE(4)).toBe(1);
      } finally {
        client.close();
      }

      // Cleanup removes socket file.
      portal.removeTerminal("t1");
      expect(existsSync(prep!.socketPath)).toBe(false);
    } finally {
      portal.dispose();
    }
  });

  test("re-binds after restart and catches up reconnecting subscribers", async () => {
    const dir = tempDir("thyra-portal-rebind-");
    const portal = createAppearancePortal({
      dir,
      upstreamAddress: "",
      forceEnable: true,
      env: { GROK_HOME: join(dir, "empty-grok") },
    });
    try {
      portal.ensureTerminal("t9", "ap1234567890", "light");
      const sockPath = join(dir, "ap1234567890.sock");
      expect(existsSync(sockPath)).toBe(true);

      const client = connectDbus(sockPath);
      try {
        await client.handshake();
        client.send(
          buildDbusMessage({
            type: 1,
            serial: 1,
            path: "/org/freedesktop/DBus",
            iface: "org.freedesktop.DBus",
            member: "AddMatch",
            destination: "org.freedesktop.DBus",
            signature: "s",
            body: dbusString(
              "type='signal',interface='org.freedesktop.portal.Settings'",
            ),
          }),
        );
        // Because ensureTerminal got an explicit appearance ("light"), the
        // reconnecting subscriber receives an immediate SettingChanged catch-up.
        const catchup = await client.waitMessage(
          "catch-up signal",
          (m) => m.type === 4 && m.member === "SettingChanged",
        );
        expect(catchup.body.readUInt32LE(catchup.body.length - 4)).toBe(2);
      } finally {
        client.close();
      }

      // Orphan pruning keeps live tokens and deletes stale socket files.
      const orphan = join(dir, "apdeadbeef00.sock");
      writeFileSync(orphan, "");
      portal.pruneOrphans(["ap1234567890"]);
      expect(existsSync(orphan)).toBe(false);
      expect(existsSync(sockPath)).toBe(true);
    } finally {
      portal.dispose();
    }
  });

  test("lists active terminal IDs and clears them on removal", () => {
    const dir = tempDir("thyra-portal-ids-");
    const portal = createAppearancePortal({
      dir,
      upstreamAddress: "",
      forceEnable: true,
      env: { GROK_HOME: join(dir, "empty-grok") },
    });
    try {
      const a = portal.prepareLaunch("dark")!;
      const b = portal.prepareLaunch("dark")!;
      portal.bindTerminal("t1", a.token);
      portal.bindTerminal("t2", b.token);
      expect(portal.terminalIds().sort()).toEqual(["t1", "t2"]);
      portal.removeTerminal("t1");
      expect(portal.terminalIds()).toEqual(["t2"]);
    } finally {
      portal.dispose();
    }
  });

  test("respects explicit theme = 'terminal' in config.toml or GROK_THEME without writing config", () => {
    const dir = tempDir("thyra-grok-cfg-");
    const home = join(dir, "grok");
    mkdirSync(home);
    writeFileSync(join(home, "config.toml"), '[ui]\ntheme = "terminal"\n');
    expect(grokUsesTerminalTheme({ GROK_HOME: home })).toBe(true);
    writeFileSync(join(home, "config.toml"), '[ui]\ntheme = "groknight"\n');
    expect(grokUsesTerminalTheme({ GROK_HOME: home })).toBe(false);
    expect(
      grokUsesTerminalTheme({ GROK_HOME: home, GROK_THEME: "terminal" }),
    ).toBe(true);
  });
});
