import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type {
  BoardMessage,
  CreateBoardMessage,
  MessageAttachment,
} from "../../../shared/messageBoard";
import { dataRoot } from "../config/data-paths";

const HELP = `Send a card to the owner's phone and browser.

  thyra show <file|folder|url>... [options]   Send files to open there
  thyra ask <question> [options]              Ask, wait, and print the answer
  thyra ask --form questions.json             Ask several questions at once
  thyra card --html page.html [options]       Send your own page

Options:
  --title <text>       Title (default: the file name, or the question)
  --note <markdown>    Text shown on the card; "-" reads standard input
  --option <label>     ask: one choice; repeat it. None means a free answer
  --multiple           ask: allow several choices
  --other              ask: also allow an answer in the owner's words
  --form <file>        A JSON list of questions:
                       [{"id","prompt","detail","type":"single|multiple|text",
                         "options":[{"label","description"}],"other","optional"}]
  --html <file>        One self-contained page. It answers by calling
                       thyra.reply(value), with any JSON value
  --wait <seconds>     Wait this long for the answer (ask: 300; otherwise 0)
  --priority <level>   low (silent), normal or high
  --key <text>         Repeat a send safely: the same key never sends twice
  --get <id>           Print a card sent earlier, with its answer
  --json               Print the whole message as JSON

ask prints the answer. Exit status: 0 answered or sent, 1 failed, 3 no answer yet.`;

type Credential = { url: string; token: string };

/** The environment, or a credential file beside Thyra's settings. */
export function agentCredential(
  env: Record<string, string | undefined> = process.env,
  directory = join(dataRoot(), "agent-clients"),
): Credential {
  if (env.THYRA_BOARD_URL && env.THYRA_BOARD_TOKEN)
    return { url: env.THYRA_BOARD_URL, token: env.THYRA_BOARD_TOKEN };
  const preferred = env.CLAUDECODE
    ? "claude-code.json"
    : env.CODEX_THREAD_ID || env.CODEX_SANDBOX
      ? "codex.json"
      : "";
  const files = existsSync(directory)
    ? readdirSync(directory).filter((name) => name.endsWith(".json"))
    : [];
  files.sort(
    (a, b) =>
      Number(b === preferred) - Number(a === preferred) || (a < b ? -1 : 1),
  );
  for (const name of files) {
    try {
      const value = JSON.parse(readFileSync(join(directory, name), "utf8"));
      if (
        typeof value.url === "string" &&
        typeof value.token === "string" &&
        !(value.expires_at <= Date.now())
      )
        return { url: value.url, token: value.token };
    } catch {
      // Not a credential file.
    }
  }
  throw new Error(
    `no agent credential: set THYRA_BOARD_URL and THYRA_BOARD_TOKEN, or save {"url","token","expires_at"} in ${directory}`,
  );
}

export function attachmentFor(
  target: string,
  cwd = process.cwd(),
): MessageAttachment {
  if (/^https?:\/\//i.test(target)) {
    const url = new URL(target);
    const name = basename(url.pathname);
    return { kind: "url", label: name || url.host, url: url.href };
  }
  let path = resolve(cwd, target);
  if (!existsSync(path)) throw new Error(`no such file: ${target}`);
  const label = basename(path) || path;
  if (statSync(path).isDirectory() && existsSync(join(path, "index.html")))
    path = join(path, "index.html");
  return { kind: "file", label: label.slice(0, 200), path };
}

type Remote = (method: string, params: unknown) => Promise<unknown>;

export async function runSendCommand(
  args: string[],
  remote: Remote,
  print: (line: string) => void = console.log,
  pollMs = 2000,
): Promise<number | null> {
  const command = args[0];
  if (command !== "show" && command !== "ask" && command !== "card")
    return null;
  const { values, positionals } = parseArgs({
    args: args.slice(1),
    allowPositionals: true,
    options: {
      title: { type: "string" },
      note: { type: "string" },
      option: { type: "string", multiple: true },
      multiple: { type: "boolean" },
      other: { type: "boolean" },
      form: { type: "string" },
      html: { type: "string" },
      wait: { type: "string" },
      priority: { type: "string" },
      key: { type: "string" },
      get: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    print(HELP);
    return 0;
  }
  const wait = Number(values.wait ?? (command === "ask" ? 300 : 0));
  if (!Number.isFinite(wait) || wait < 0) throw new Error("invalid --wait");

  let message: BoardMessage;
  if (values.get)
    message = (await remote("get", { id: values.get })) as BoardMessage;
  else {
    const read = (path: string) =>
      readFileSync(path === "-" ? 0 : resolve(path), "utf8");
    const card: CreateBoardMessage = {
      title: values.title ?? "",
      body: values.note === "-" ? read("-") : (values.note ?? ""),
      format: "markdown",
      author_label: process.env.CLAUDECODE
        ? "Claude Code"
        : process.env.CODEX_THREAD_ID
          ? "Codex"
          : "Agent",
    };
    if (values.priority)
      card.priority = values.priority as CreateBoardMessage["priority"];
    if (values.key) card.idempotency_key = values.key;
    if (process.env.HC_TERMINAL_ID)
      card.source = { pane_id: process.env.HC_TERMINAL_ID };
    if (values.html) card.html = read(values.html);
    if (command === "ask") {
      const prompt = positionals.join(" ").trim();
      if (values.form) card.questions = JSON.parse(read(values.form));
      else if (!values.html) {
        if (!prompt) throw new Error("ask needs a question; see --help");
        card.questions = [
          values.option?.length
            ? {
                id: "answer",
                prompt,
                type: values.multiple ? "multiple" : "single",
                options: values.option.map((label) => ({ label })),
                ...(values.other ? { other: true } : {}),
              }
            : { id: "answer", prompt, type: "text" },
        ];
      }
      card.title ||= prompt.slice(0, 200) || "Question";
    } else {
      if (command === "show" && !positionals.length)
        throw new Error("show needs a file, folder or URL; see --help");
      if (command === "card" && !values.html && !card.body)
        throw new Error("card needs --html or --note; see --help");
      card.attachments = positionals.map((target) => attachmentFor(target));
      card.title ||= card.attachments[0]?.label ?? "Message";
    }
    message = (await remote("create", card)) as BoardMessage;
  }

  const id = message.id;
  const deadline = Date.now() + wait * 1000;
  while (message.reply === undefined && Date.now() < deadline) {
    await Bun.sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    message = (await remote("get", { id })) as BoardMessage;
  }
  if (values.json) print(JSON.stringify(message));
  else if (message.reply !== undefined) {
    const single =
      message.questions?.length === 1 && message.questions[0]!.id === "answer"
        ? JSON.parse(message.reply).answer
        : message.reply;
    print(Array.isArray(single) ? single.join("\n") : String(single));
  } else if (command === "ask" || wait > 0 || values.get)
    print(`No answer yet. Check again: thyra ask --get ${id} --wait 300`);
  else print(`Sent ${id}`);
  return message.reply === undefined &&
    (command === "ask" || wait > 0 || values.get)
    ? 3
    : 0;
}
