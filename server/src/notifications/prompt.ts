import { createHash } from "node:crypto";
import type { HerdrCoreAdapter } from "../herdr-core/rpc-adapter";

export function waiting(status: string) {
  return [
    "blocked",
    "waiting",
    "needs-input",
    "needs_input",
    "needs_approval",
    "needs-approval",
  ].includes(status);
}

export async function screen(
  herdr: Pick<HerdrCoreAdapter, "call">,
  paneId: string,
) {
  // ANSI is the passive read path. Never scroll an alternate-screen app.
  const result = await herdr.call(
    "pane.read",
    { pane_id: paneId, source: "recent_unwrapped", lines: 40, format: "ansi" },
    3000,
  );
  const text = (result?.read ?? result)?.text;
  return typeof text === "string" ? Bun.stripANSI(text).trim() : "";
}

export function parseScreen(agent: string, text: string) {
  const fingerprint = createHash("sha256").update(text).digest("hex");
  const lines = text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !/^[-\u2500\u2501\u2550\u2502\s]+$/.test(s));
  const summary =
    lines
      .findLast(
        (s) =>
          !/^([>$%\u276f\u203a\u276e]|\? for shortcuts|.*context left|.*bypass permissions|.*esc to interrupt)/i.test(
            s,
          ),
      )
      ?.slice(0, 300) ?? "";
  const tail = lines.slice(-20);
  const question = tail.findLast((line) => line.includes("?")) ?? summary;
  const base = { fingerprint, summary, question: question.slice(0, 400) };
  const codex = /^codex$/i.test(agent);
  const claude = /^(claude|claude code|claude-code)$/i.test(agent);
  if (!codex && !claude) return base;
  const start = tail.findLastIndex((s) =>
    /^(?:Do you want to (?:proceed|allow|make|create|run|edit)|Would you like to (?:run|make|apply|proceed)|Allow )/i.test(
      s,
    ),
  );
  if (start < 0) return base;
  const menu = tail.slice(start + 1);
  const first = menu.findIndex((s) => /1\.\s+Yes/i.test(s));
  if (first < 0) return base;
  const choices = menu.flatMap((line) => {
    const match = /^[>\u276f\u203a\u25b6]?\s*(\d)\.\s+(.+)$/.exec(line);
    return match ? [{ key: match[1]!, label: match[2]! }] : [];
  });
  const yes = choices[0],
    no = choices.at(-1);
  if (
    !yes ||
    !no ||
    yes.key !== "1" ||
    !/^yes(?:, proceed)?(?: \(y\))?$/i.test(yes.label) ||
    !/^no\b/i.test(no.label) ||
    !choices.every((c, i) => Number(c.key) === i + 1) ||
    !menu.at(-1)?.match(/(?:\d\.\s+No\b|^esc |^press |^enter |^tab )/i)
  )
    return base;
  // Never choose the persistent permission option. Only use shortcuts actually offered.
  const approval =
    codex && /\(y\)$/i.test(yes.label) && /\(esc\)$/i.test(no.label)
      ? { approve: ["y"], deny: ["esc"] }
      : claude
        ? { approve: ["1", "enter"], deny: [no.key, "enter"] }
        : undefined;
  if (!approval) return base;
  const context = tail
    .slice(Math.max(0, start - (claude ? 4 : 0)), start + 1 + first)
    .join("\n");
  return {
    ...base,
    approval,
    question: context.slice(-600),
    choices: choices.map((c) => c.label.slice(0, 100)),
  };
}
