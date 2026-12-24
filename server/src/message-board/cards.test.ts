import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardMessage } from "../../../shared/messageBoard";
import { openAccountDatabase } from "../accounts/database";
import { messagePreview } from "../notifications/pipeline";
import { agentCredential, attachmentFor, runSendCommand } from "./send";
import { handleAgentBoard } from "./http";
import { createMessageBoard } from "./service";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});
function board() {
  const db = openAccountDatabase(":memory:");
  cleanup.push(() => db.close());
  return createMessageBoard(db);
}
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "thyra-cards-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const create = (b: ReturnType<typeof board>, params: unknown) =>
  b.execute("local", "agent", "create", params) as BoardMessage;

test("a form keeps its questions and accepts only complete, listed answers", () => {
  const b = board();
  const sent = create(b, {
    title: "Next run",
    questions: [
      { prompt: "Which model?", options: ["Small", { label: "Large" }] },
      {
        id: "sets",
        prompt: "Which data?",
        type: "multiple",
        options: ["A", "B"],
      },
      { id: "note", prompt: "Anything else?", optional: true },
    ],
  });
  expect(sent.questions?.map((q) => [q.id, q.type])).toEqual([
    ["q1", "single"],
    ["sets", "multiple"],
    ["note", "text"],
  ]);
  expect(sent.reply_requested).toBe(true);
  for (const bad of [
    "Large",
    "{}",
    JSON.stringify({ q1: "Huge", sets: ["A"] }),
    JSON.stringify({ q1: "Large", sets: "A" }),
    JSON.stringify({ q1: "Large", sets: ["A"], extra: "x" }),
  ])
    expect(() => b.reply("local", sent.id, bad)).toThrow();
  b.reply("local", sent.id, JSON.stringify({ q1: "Large", sets: ["A", "B"] }));
  expect(JSON.parse(b.get("local", sent.id).reply!)).toEqual({
    q1: "Large",
    sets: ["A", "B"],
  });
  expect(() => b.reply("local", sent.id, "{}")).toThrow();
});

test("invalid cards are refused", () => {
  const b = board();
  const q = { prompt: "?", options: ["A"] };
  for (const extra of [
    { questions: [] },
    { questions: [{ prompt: "?", options: [] }] },
    { questions: [{ prompt: "?", options: ["A", "A"] }] },
    {
      questions: [
        { ...q, id: "x" },
        { ...q, id: "x" },
      ],
    },
    { questions: [{ prompt: "?", type: "text", options: ["A"] }] },
    { questions: [q], choices: ["A"] },
    { questions: [q], html: "<p>" },
    { format: "html" },
    { html: "a".repeat(1024 * 1024 + 1) },
  ])
    expect(() => create(b, { title: "x", ...extra })).toThrow();
});

test("lists leave a page out, opening the message returns it", () => {
  const b = board();
  const sent = create(b, { title: "Page", html: "<button>Go</button>" });
  const { messages } = b.execute("local", "browser", "list", {}) as {
    messages: BoardMessage[];
  };
  expect(messages[0]).toMatchObject({ has_html: true });
  expect(messages[0]?.html).toBeUndefined();
  expect(b.get("local", sent.id).html).toBe("<button>Go</button>");
});

test("a message that names only its terminal is given a place", async () => {
  const b = board();
  const { token } = b.issue("local", {
    label: "agent",
    scopes: ["create"],
    expires_at: Date.now() + 60000,
  });
  const response = await handleAgentBoard(
    new Request("http://127.0.0.1/", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        method: "create",
        params: { title: "x", source: { pane_id: "t1" } },
      }),
    }),
    b,
    async () => ({ connection_id: "local", workspace_id: "w1", pane_id: "p1" }),
  );
  expect((await response.json()).result.source).toEqual({
    pane_id: "p1",
    connection_id: "local",
    workspace_id: "w1",
  });
});

test("the lock screen shows text without Markdown marks", () => {
  const b = board();
  const preview = (params: object) =>
    messagePreview(create(b, { title: "x", ...params }));
  expect(
    preview({
      format: "markdown",
      body: "# Result\n\n**Loss** fell to `0.1`, see [plot](https://e.org/a)\n\n| a | b |\n|---|---|\n| 1 | 2 |",
    }),
  ).toBe("Result\nLoss fell to 0.1, see plot\n| a | b |\n| 1 | 2 |");
  expect(preview({ body: "2 * 3 * 4" })).toBe("2 * 3 * 4");
  expect(preview({ questions: [{ prompt: "Ship it?" }] })).toBe("Ship it?");
  expect(
    preview({ attachments: [{ kind: "file", label: "a.html", path: "/a" }] }),
  ).toBe("a.html");
});

test("show resolves files, opens a folder's index and refuses missing paths", () => {
  const dir = folder();
  writeFileSync(join(dir, "loss.png"), "x");
  mkdirSync(join(dir, "report"));
  writeFileSync(join(dir, "report", "index.html"), "<p>");
  expect(attachmentFor("loss.png", dir)).toEqual({
    kind: "file",
    label: "loss.png",
    path: join(dir, "loss.png"),
  });
  expect(attachmentFor("report", dir).path).toBe(
    join(dir, "report", "index.html"),
  );
  expect(attachmentFor("https://e.org/r/run.html").label).toBe("run.html");
  expect(() => attachmentFor("nope", dir)).toThrow("no such file");
});

test("credentials come from the environment, then an unexpired file", () => {
  const dir = folder();
  expect(() => agentCredential({}, dir)).toThrow("no agent credential");
  const save = (name: string, token: string, expires_at: number) =>
    writeFileSync(
      join(dir, name),
      JSON.stringify({ url: "http://127.0.0.1:1", token, expires_at }),
    );
  save("claude-code.json", "old", 1);
  save("codex.json", "good", Date.now() + 60000);
  expect(agentCredential({ CLAUDECODE: "1" }, dir).token).toBe("good");
  expect(
    agentCredential(
      { THYRA_BOARD_URL: "https://x", THYRA_BOARD_TOKEN: "env" },
      dir,
    ).token,
  ).toBe("env");
});

test("ask waits for the answer and prints it", async () => {
  const b = board();
  const lines: string[] = [];
  const remote = async (method: string, params: unknown) => {
    const result = b.execute("local", "agent", method, params) as BoardMessage;
    if (method === "create")
      b.reply("local", result.id, JSON.stringify({ answer: "Yes" }));
    return result;
  };
  const args = ["ask", "Ship it?", "--option", "Yes", "--option", "No"];
  expect(await runSendCommand(args, remote, (l) => lines.push(l), 1)).toBe(0);
  expect(lines).toEqual(["Yes"]);
  const silent = async (method: string, params: unknown) =>
    b.execute("local", "agent", method, params);
  expect(
    await runSendCommand([...args, "--wait", "0"], silent, () => {}, 1),
  ).toBe(3);
  expect(await runSendCommand(["message-board"], silent)).toBeNull();
});
