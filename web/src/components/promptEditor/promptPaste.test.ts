import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  createPromptPasteQueue,
  routePromptPaste,
  pastePromptText,
  type PromptPaste,
} from "./promptPaste";
import { pastePromptImages, draftPromptImages } from "./draftImages";
import {
  readTerminalComposerDraft,
  resetTerminalComposerForTest,
  writeTerminalComposerDraft,
  readComposerImages,
  terminalComposerDraftKey,
} from "../../terminalComposer";
import { submitTerminalComposerDraft } from "../../terminalPaste";

beforeEach(resetTerminalComposerForTest);
afterAll(resetTerminalComposerForTest);

test("only a visible prompt editor takes the terminal paste", async () => {
  let visible = false;
  const received: PromptPaste[] = [];
  const editor = {
    visible: () => visible,
    async paste(source: PromptPaste | Promise<PromptPaste>) {
      received.push(await source);
    },
  };
  expect(routePromptPaste(null, "closed")).toBeUndefined();
  expect(routePromptPaste(editor, "hidden")).toBeUndefined();
  expect(routePromptPaste({ visible: () => true }, "shell")).toBeUndefined();
  visible = true;
  const files = [new File(["file"], "shot.png")];
  await routePromptPaste(editor, files);
  await routePromptPaste(editor, Promise.resolve("text"));
  expect(received).toEqual([files, "text"]);
});

test("a slow clipboard read reserves its place before native paste and drop", async () => {
  const queue = createPromptPasteQueue();
  const received: PromptPaste[] = [];
  const insert = (payload: PromptPaste) => {
    received.push(payload);
  };
  let release!: (text: string) => void;
  const slow = new Promise<string>((r) => {
    release = r;
  });
  const images = [new Blob(["image"])];
  const pastes = [
    queue(slow, insert),
    queue(Promise.resolve("second"), insert),
    queue(images, insert),
    queue("fourth", insert),
  ];
  expect(received).toEqual([]);
  release("first");
  await Promise.all(pastes);
  expect(received).toEqual(["first", "second", images, "fourth"]);
});

function draft(key: string) {
  const text = () => readTerminalComposerDraft(key);
  let start = 0,
    end = 0;
  return {
    text,
    focus() {},
    hasFocus: () => true,
    selection: () => ({ start, end }),
    setText(value: string) {
      writeTerminalComposerDraft(key, value);
      end = value.length;
    },
    insertText(value: string) {
      writeTerminalComposerDraft(
        key,
        text().slice(0, start) + value + text().slice(end),
      );
      start += value.length;
      end = start;
    },
  };
}

test("pasting a URL creates a link from selected text", () => {
  const surface = draft(terminalComposerDraftKey("links", 1, "p"));
  surface.setText("site");
  pastePromptText(surface, "https://example.org");
  expect(surface.text()).toBe("[site](https://example.org)");
});

test("upload completion order never determines the insertion point", async () => {
  const key = terminalComposerDraftKey("paste", 1, "p");
  const surface = draft(key);
  const files = [new File(["abc"], "a.png", { type: "image/png" })];
  let release!: (path: string) => void;
  const slow = new Promise<string>((r) => {
    release = r;
  });
  const first = pastePromptImages(key, files, () => slow, surface);
  surface.insertText("between ");
  const second = pastePromptImages(key, files, async () => "/2.png", surface);
  await second;
  expect(surface.text()).toBe("[Image #1] between [Image #2] ");
  expect(readComposerImages(key).map((i) => i.path)).toEqual([null, "/2.png"]);
  expect(draftPromptImages(key).pending?.(1)).toBe(true);
  expect(draftPromptImages(key).pasted(1, surface.text())).toStartWith("blob:");
  surface.insertText("after");
  release("/1.png");
  await first;
  let sent = "";
  await submitTerminalComposerDraft(key, surface.text(), async (text) => {
    sent = text;
  });
  expect(sent).toBe("/1.png between /2.png after");
});

test("a failed image restores the selection's text without disturbing a later paste", async () => {
  const key = terminalComposerDraftKey("rollback", 1, "p");
  const surface = draft(key);
  surface.setText("selected");
  const files = [new File(["abc"], "a.png", { type: "image/png" })];
  await expect(
    pastePromptImages(
      key,
      files,
      async () => {
        throw new Error("failed");
      },
      surface,
    ),
  ).rejects.toThrow("failed");
  expect(surface.text()).toBe("selected");
  expect(readComposerImages(key)).toHaveLength(0);
  const next = draft(terminalComposerDraftKey("interleaved", 1, "p"));
  const waiting = pastePromptImages(
    terminalComposerDraftKey("interleaved", 1, "p"),
    files,
    async () => {
      throw new Error("failed");
    },
    next,
  );
  next.insertText("keep");
  await expect(waiting).rejects.toThrow("failed");
  expect(next.text().trim()).toBe("keep");
});

test("Round 5 F7: failed pending upload renumbered by Restore removes its live ref without touching restored #1", async () => {
  const {
    preserveUncertainComposerSubmission,
    restoreUncertainComposerSubmission,
  } = await import("../../terminalPaste");
  const key = terminalComposerDraftKey("r5-f7", 1, "p");
  const surface = draft(key);

  let rejectUpload!: (err: Error) => void;
  const files = [new File(["abc"], "fail.png", { type: "image/png" })];
  const pending = pastePromptImages(
    key,
    files,
    () =>
      new Promise<string>((_res, rej) => {
        rejectUpload = rej;
      }),
    surface,
  );
  expect(surface.text()).toBe("[Image #1] ");

  // Uncertain submission with its own [Image #1] arrives while upload is pending,
  // and user clicks Restore: restored stays #1, pending upload is renumbered #1 -> #2.
  preserveUncertainComposerSubmission(key, "[Image #1] restored", [
    {
      id: "restored-1",
      ref: 1,
      path: "/tmp/restored.png",
      file: new File(["r"], "r.png", { type: "image/png" }),
    },
  ]);
  expect(restoreUncertainComposerSubmission(key)).toBe(true);
  expect(readTerminalComposerDraft(key)).toContain("[Image #1] restored");
  expect(readTerminalComposerDraft(key)).toContain("[Image #2]");

  // Now pending upload fails: must strip [Image #2] and preserve restored [Image #1]!
  rejectUpload(new Error("upload boom"));
  await expect(pending).rejects.toThrow("upload boom");
  expect(readTerminalComposerDraft(key)).toContain("[Image #1] restored");
  expect(readTerminalComposerDraft(key)).not.toContain("[Image #2]");
  expect(readComposerImages(key).map((i) => [i.ref, i.path])).toEqual([
    [1, "/tmp/restored.png"],
  ]);
});
