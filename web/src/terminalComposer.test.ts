import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import { BridgeError } from "./bridgeError";
import {
  activateTerminalComposerDraftScope,
  beginTerminalComposerSubmission,
  beginTerminalComposerUpload,
  clearTerminalComposerDraft,
  clearTerminalComposerDrafts,
  finishTerminalComposerSubmission,
  finishTerminalComposerUpload,
  insertIntoTerminalComposerDraft,
  readTerminalComposerDraft,
  readTerminalComposerSelection,
  subscribeTerminalComposerDraft,
  subscribeTerminalComposerSubmission,
  subscribeTerminalComposerUpload,
  terminalComposerCloseWarning,
  terminalComposerDraftCount,
  terminalComposerDraftKey,
  terminalComposerDraftPaneIds,
  terminalComposerInsertAtCaret,
  terminalComposerSubmissionPending,
  terminalComposerUploadCount,
  writeTerminalComposerDraft,
  writeTerminalComposerSelection,
  readComposerImages,
  setComposerImages,
  readUncertainComposerSubmission,
  composerImageToken,
  terminalComposerImageFiles,
  uploadTerminalComposerImages,
  commitTextComposition,
  COMPOSITION_COMMIT_TIMEOUT_MS,
  resetTerminalComposerForTest,
} from "./terminalComposer";
import {
  dismissUncertainComposerSubmission,
  PartialSubmissionError,
  preserveUncertainComposerSubmission,
  recordActiveUncertainComposerSubmission,
  restoreUncertainComposerSubmission,
  submitTerminalComposerDraft,
  terminalComposerRequest,
  terminalComposerSend,
  terminalComposerTypedText,
  UncertainSubmissionError,
} from "./terminalPaste";
import { promptForSend } from "./agentSession/promptImages";

// The draft store is module state shared with other test files in a run.
beforeAll(resetTerminalComposerForTest);
afterAll(resetTerminalComposerForTest);

describe("terminal composer drafts", () => {
  test("scopes drafts by connection, generation, and pane", () => {
    const first = terminalComposerDraftKey("conn-a", 1, "pane-1");
    const switchedPane = terminalComposerDraftKey("conn-a", 1, "pane-2");
    const reconnected = terminalComposerDraftKey("conn-a", 2, "pane-1");
    const otherConnection = terminalComposerDraftKey("conn-b", 1, "pane-1");
    const keys = [first, switchedPane, reconnected, otherConnection];
    expect(new Set(keys).size).toBe(keys.length);

    writeTerminalComposerDraft(first, "draft one");
    writeTerminalComposerDraft(switchedPane, "draft two");
    expect(readTerminalComposerDraft(first)).toBe("draft one");
    expect(readTerminalComposerDraft(switchedPane)).toBe("draft two");
    expect(readTerminalComposerDraft(reconnected)).toBe("");
    expect(readTerminalComposerDraft(otherConnection)).toBe("");

    clearTerminalComposerDraft(first);
    clearTerminalComposerDraft(switchedPane);
  });

  test("digit-ending connection ids cannot collide across generations", () => {
    const first = terminalComposerDraftKey("srv1", 2, "pane-1");
    const second = terminalComposerDraftKey("srv", 12, "pane-1");
    expect(first).not.toBe(second);

    writeTerminalComposerDraft(first, "draft one");
    writeTerminalComposerDraft(second, "draft two");
    expect(readTerminalComposerDraft(first)).toBe("draft one");
    expect(readTerminalComposerDraft(second)).toBe("draft two");

    clearTerminalComposerDraft(first);
    clearTerminalComposerDraft(second);
  });

  test("drops empty drafts instead of retaining them", () => {
    const key = terminalComposerDraftKey("conn-c", 1, "pane-9");
    const before = terminalComposerDraftCount();
    writeTerminalComposerDraft(key, "hello");
    expect(terminalComposerDraftCount()).toBe(before + 1);
    writeTerminalComposerDraft(key, "");
    expect(terminalComposerDraftCount()).toBe(before);
    expect(readTerminalComposerDraft(key)).toBe("");
  });

  test("finds and clears drafts only for the given panes", () => {
    writeTerminalComposerDraft(terminalComposerDraftKey("c", 1, "p1"), "a");
    writeTerminalComposerDraft(terminalComposerDraftKey("c", 1, "p2"), "");
    writeTerminalComposerDraft(terminalComposerDraftKey("c", 1, "p3"), "b");
    writeTerminalComposerDraft(terminalComposerDraftKey("c", 2, "p1"), "gen");

    expect(terminalComposerDraftPaneIds("c", 1, ["p1", "p2", "p3"])).toEqual([
      "p1",
      "p3",
    ]);

    clearTerminalComposerDrafts("c", 1, ["p1", "p3"]);
    expect(terminalComposerDraftPaneIds("c", 1, ["p1", "p2", "p3"])).toEqual(
      [],
    );
    // Other generations stay untouched.
    expect(
      readTerminalComposerDraft(terminalComposerDraftKey("c", 2, "p1")),
    ).toBe("gen");
    clearTerminalComposerDrafts("c", 2, ["p1"]);
  });

  test("notifies active composers when async work updates a draft", () => {
    const key = terminalComposerDraftKey("notify", 1, "p1");
    const observed: string[] = [];
    const unsubscribe = subscribeTerminalComposerDraft(key, (text) =>
      observed.push(text),
    );

    writeTerminalComposerDraft(key, "sent command");
    clearTerminalComposerDraft(key);
    unsubscribe();
    writeTerminalComposerDraft(key, "after unsubscribe");

    expect(observed).toEqual(["sent command", ""]);
    clearTerminalComposerDraft(key);
  });

  test("serializes submissions per draft key across mounts", () => {
    const first = terminalComposerDraftKey("submit", 1, "p1");
    const otherPane = terminalComposerDraftKey("submit", 1, "p2");
    const observed: boolean[] = [];
    const unsubscribe = subscribeTerminalComposerSubmission(first, (pending) =>
      observed.push(pending),
    );

    expect(beginTerminalComposerSubmission(first)).toBe(true);
    expect(terminalComposerSubmissionPending(first)).toBe(true);
    expect(beginTerminalComposerSubmission(first)).toBe(false);
    expect(beginTerminalComposerSubmission(otherPane)).toBe(true);

    finishTerminalComposerSubmission(first);
    expect(terminalComposerSubmissionPending(first)).toBe(false);
    expect(observed).toEqual([true, false]);

    unsubscribe();
    finishTerminalComposerSubmission(otherPane);
  });

  test("tracks uploads across composer remounts", () => {
    const key = terminalComposerDraftKey("upload-pending", 1, "p1");
    const observed: number[] = [];
    const unsubscribe = subscribeTerminalComposerUpload(key, (count) =>
      observed.push(count),
    );

    expect(beginTerminalComposerUpload(key)).toBe(true);
    expect(terminalComposerUploadCount(key)).toBe(1);
    expect(beginTerminalComposerUpload(key)).toBe(true);
    finishTerminalComposerUpload(key);
    expect(terminalComposerUploadCount(key)).toBe(1);
    finishTerminalComposerUpload(key);

    expect(terminalComposerUploadCount(key)).toBe(0);
    expect(observed).toEqual([1, 2, 1, 0]);
    unsubscribe();
  });

  test("inserts async results into the latest shared draft", () => {
    const key = terminalComposerDraftKey("upload", 1, "p1");
    writeTerminalComposerDraft(key, "newer edits");

    expect(insertIntoTerminalComposerDraft(key, "/tmp/image.png")).toEqual({
      text: "newer edits /tmp/image.png ",
      caret: 27,
    });
    expect(readTerminalComposerDraft(key)).toBe("newer edits /tmp/image.png ");

    clearTerminalComposerDraft(key);
  });

  test("uses the latest shared caret when an upload completes after remount", () => {
    const key = terminalComposerDraftKey("caret", 1, "p1");
    writeTerminalComposerDraft(key, "echo after");
    // A newly mounted textarea publishes its current selection under the same
    // draft key before an upload started by the prior mount completes.
    writeTerminalComposerSelection(key, 5, 5);

    expect(insertIntoTerminalComposerDraft(key, "/tmp/image.png")).toEqual({
      text: "echo /tmp/image.png after",
      caret: 20,
    });
    expect(readTerminalComposerSelection(key)).toEqual({ start: 20, end: 20 });

    clearTerminalComposerDraft(key);
    expect(readTerminalComposerSelection(key)).toBeNull();
  });

  test("retires drafts, submissions, uploads, and stale writes on scope changes", () => {
    const first = terminalComposerDraftKey("conn-a", 1, "p1");
    const second = terminalComposerDraftKey("conn-b", 2, "p1");
    activateTerminalComposerDraftScope("conn-a", 1);
    writeTerminalComposerDraft(first, "secret command");
    expect(beginTerminalComposerSubmission(first)).toBe(true);
    expect(beginTerminalComposerUpload(first)).toBe(true);

    activateTerminalComposerDraftScope("conn-b", 2);

    expect(readTerminalComposerDraft(first)).toBe("");
    expect(terminalComposerSubmissionPending(first)).toBe(false);
    expect(terminalComposerUploadCount(first)).toBe(0);
    writeTerminalComposerDraft(first, "restored by stale failure");
    expect(insertIntoTerminalComposerDraft(first, "/tmp/stale.png")).toEqual({
      text: "",
      caret: 0,
    });
    expect(readTerminalComposerDraft(first)).toBe("");

    writeTerminalComposerDraft(second, "current draft");
    expect(readTerminalComposerDraft(second)).toBe("current draft");
    clearTerminalComposerDraft(second);
  });

  test("pane closure retires async work for that draft key", () => {
    const key = terminalComposerDraftKey("conn-b", 2, "closing-pane");
    writeTerminalComposerDraft(key, "draft");
    expect(beginTerminalComposerSubmission(key)).toBe(true);
    expect(beginTerminalComposerUpload(key)).toBe(true);

    clearTerminalComposerDrafts("conn-b", 2, ["closing-pane"]);

    expect(terminalComposerSubmissionPending(key)).toBe(false);
    expect(terminalComposerUploadCount(key)).toBe(0);
    expect(beginTerminalComposerSubmission(key)).toBe(false);
    expect(beginTerminalComposerUpload(key)).toBe(false);
    expect(insertIntoTerminalComposerDraft(key, "/tmp/stale.png")).toEqual({
      text: "",
      caret: 0,
    });
  });

  test("close warning matches the draft count", () => {
    expect(terminalComposerCloseWarning(0)).toBe("");
    expect(terminalComposerCloseWarning(1)).toBe(
      " The unsent composer draft will be discarded.",
    );
    expect(terminalComposerCloseWarning(3)).toBe(
      " 3 unsent composer drafts will be discarded.",
    );
  });
});

describe("terminal composer request", () => {
  test("inserts text without any keys when not submitting", () => {
    const request = terminalComposerRequest("p3", "echo 你好", false);
    expect(request.method).toBe("pane.send_input");
    expect(request.params).toEqual({
      pane_id: "p3",
      text: "echo 你好",
      keys: [],
    });
  });

  test("sends exactly one enter key when submitting", () => {
    const request = terminalComposerRequest("p3", "ls", true);
    expect(request.params.keys).toEqual(["enter"]);
  });

  test("normalizes newlines like terminal paste", () => {
    const request = terminalComposerRequest("p3", "one\r\ntwo\nthree", true);
    expect(request.params.text).toBe("one\rtwo\rthree");
  });
});

describe("terminal composer caret insertion", () => {
  const insert = (
    text: string,
    selectionStart: number,
    selectionEnd: number,
    insertion: string,
  ) =>
    terminalComposerInsertAtCaret(
      text,
      selectionStart,
      selectionEnd,
      insertion,
    );

  test("inserts into empty text with a trailing space", () => {
    expect(insert("", 0, 0, "/tmp/a.png")).toEqual({
      text: "/tmp/a.png ",
      caret: 11,
    });
  });

  test("pads around non-whitespace neighbors", () => {
    expect(insert("cat", 3, 3, "/tmp/a.png")).toEqual({
      text: "cat /tmp/a.png ",
      caret: 15,
    });
    expect(insert("|base64", 0, 0, "/tmp/a.png")).toEqual({
      text: "/tmp/a.png |base64",
      caret: 11,
    });
    expect(insert("echo hi", 4, 4, "/tmp/a.png")).toEqual({
      text: "echo /tmp/a.png hi",
      caret: 15,
    });
  });

  test("continued typing after an end insertion stays a separate word", () => {
    const inserted = insert("cat", 3, 3, "/tmp/a.png");
    expect(`${inserted.text}hello`).toBe("cat /tmp/a.png hello");
  });

  test("does not double up existing whitespace", () => {
    expect(insert("cat ", 4, 4, "/tmp/a.png")).toEqual({
      text: "cat /tmp/a.png ",
      caret: 15,
    });
    expect(insert(" /tmp", 0, 0, "x.png")).toEqual({
      text: "x.png /tmp",
      caret: 5,
    });
  });

  test("replaces the current selection", () => {
    expect(insert("cat old.png now", 4, 11, "/tmp/new.png")).toEqual({
      text: "cat /tmp/new.png now",
      caret: 16,
    });
  });
});

describe("terminal composer core", () => {
  test("a send clears the submitted text and keeps later typing", async () => {
    activateTerminalComposerDraftScope("core", 1);
    const key = terminalComposerDraftKey("core", 1, "send");
    writeTerminalComposerDraft(key, "fix the bug");
    const sent: string[] = [];
    const sending = submitTerminalComposerDraft(
      key,
      "fix the bug",
      async (text) => {
        sent.push(text);
        // Typing while the request is in flight stays in the draft.
        expect(readTerminalComposerDraft(key)).toBe("");
        writeTerminalComposerDraft(key, "next");
      },
    );
    // A second send of the same draft is refused while the first runs.
    expect(
      await submitTerminalComposerDraft(key, "fix the bug", async () => {}),
    ).toBe(false);
    expect(await sending).toBe(true);
    expect(sent).toEqual(["fix the bug"]);
    expect(readTerminalComposerDraft(key)).toBe("next");
    expect(terminalComposerSubmissionPending(key)).toBe(false);
    clearTerminalComposerDraft(key);
  });

  test("a failed send restores the draft ahead of later typing", async () => {
    activateTerminalComposerDraftScope("core", 1);
    const key = terminalComposerDraftKey("core", 1, "fail");
    writeTerminalComposerDraft(key, "line one\nline two");
    const failure = submitTerminalComposerDraft(
      key,
      "line one\nline two",
      async () => {
        writeTerminalComposerDraft(key, " and more");
        throw new Error("offline");
      },
    );
    await expect(failure).rejects.toThrow("offline");
    expect(readTerminalComposerDraft(key)).toBe("line one\nline two and more");
    expect(terminalComposerSubmissionPending(key)).toBe(false);
    clearTerminalComposerDraft(key);
  });

  test("empty drafts and drafts with uploads in flight are not sent", async () => {
    activateTerminalComposerDraftScope("core", 1);
    const key = terminalComposerDraftKey("core", 1, "busy");
    const send = async () => {
      throw new Error("must not send");
    };
    expect(await submitTerminalComposerDraft(key, "", send)).toBe(false);
    writeTerminalComposerDraft(key, "see image");
    beginTerminalComposerUpload(key);
    expect(await submitTerminalComposerDraft(key, "see image", send)).toBe(
      false,
    );
    expect(readTerminalComposerDraft(key)).toBe("see image");
    finishTerminalComposerUpload(key);
    clearTerminalComposerDraft(key);
  });

  test("uploads insert each image path and skip other files", async () => {
    activateTerminalComposerDraftScope("core", 1);
    const key = terminalComposerDraftKey("core", 1, "upload");
    writeTerminalComposerDraft(key, "look at");
    const counts: number[] = [];
    const unsubscribe = subscribeTerminalComposerUpload(key, (count) =>
      counts.push(count),
    );
    const files = [
      new File(["a"], "a.png", { type: "image/png" }),
      new File(["b"], "notes.txt", { type: "text/plain" }),
      new File(["c"], "clipboard", { type: "" }),
    ];
    await uploadTerminalComposerImages(
      key,
      files,
      async (file) => `/tmp/${file.name}`,
      (target, path) => insertIntoTerminalComposerDraft(target, path),
    );
    expect(readTerminalComposerDraft(key)).toBe(
      "look at /tmp/a.png /tmp/clipboard ",
    );
    expect(counts).toEqual([1, 0]);
    unsubscribe();
    clearTerminalComposerDraft(key);
  });

  test("a failed upload ends the upload and rethrows", async () => {
    activateTerminalComposerDraftScope("core", 1);
    const key = terminalComposerDraftKey("core", 1, "upload-fail");
    await expect(
      uploadTerminalComposerImages(
        key,
        [new File(["a"], "a.png", { type: "image/png" })],
        async () => {
          throw new Error("too large");
        },
        () => {},
      ),
    ).rejects.toThrow("too large");
    expect(terminalComposerUploadCount(key)).toBe(0);
  });

  test("image files are picked from mixed clipboard files", () => {
    const png = new File(["a"], "a.png", { type: "image/png" });
    const text = new File(["b"], "b.txt", { type: "text/plain" });
    expect(terminalComposerImageFiles([png, null, text])).toEqual([png]);
  });
});

describe("terminal composer send encoding", () => {
  test("a single line is typed atomically via pane.send_input with paste: false", () => {
    expect(terminalComposerSend("p1", "fix the bug", true)).toEqual({
      kind: "type",
      text: "fix the bug",
      enter: true,
      request: {
        method: "pane.send_input",
        params: {
          pane_id: "p1",
          text: "fix the bug",
          keys: ["enter"],
          paste: false,
        },
      },
    });
    expect(terminalComposerSend("p1", "draft", false)).toEqual({
      kind: "type",
      text: "draft",
      enter: false,
      request: {
        method: "pane.send_input",
        params: {
          pane_id: "p1",
          text: "draft",
          keys: [],
          paste: false,
        },
      },
    });
  });

  test("control characters in a typed line cannot act as keys", () => {
    expect(terminalComposerTypedText("a\tb\x1b[A\x03c\x7fd\u0085e\u0000")).toBe(
      "a b[Acde",
    );
    expect(terminalComposerSend("p1", "x\x1b\x04y", true)).toEqual({
      kind: "type",
      text: "xy",
      enter: true,
      request: {
        method: "pane.send_input",
        params: {
          pane_id: "p1",
          text: "xy",
          keys: ["enter"],
          paste: false,
        },
      },
    });
    // Printable text beyond ASCII stays as it is.
    expect(terminalComposerTypedText("修复 ✓ émoji 🚀")).toBe(
      "修复 ✓ émoji 🚀",
    );
  });

  test("insert-only multiline drafts require bracketed paste so newlines never execute", () => {
    expect(terminalComposerRequest("p1", "line 1\nline 2", false)).toEqual({
      method: "pane.send_input",
      params: {
        pane_id: "p1",
        text: "line 1\rline 2",
        keys: [],
        require_bracketed_paste: true,
      },
    });
    expect(terminalComposerRequest("p1", "line 1\nline 2", true)).toEqual({
      method: "pane.send_input",
      params: {
        pane_id: "p1",
        text: "line 1\rline 2",
        keys: ["enter"],
      },
    });
  });

  test("multiple lines keep the paste path", () => {
    for (const text of ["one\ntwo", "one\r\ntwo", "one\u2028two"]) {
      const send = terminalComposerSend("p1", text, true);
      expect(send.kind).toBe("paste");
      if (send.kind === "paste")
        expect(send.request).toEqual(terminalComposerRequest("p1", text, true));
    }
  });
});

describe("committing an IME composition before sending", () => {
  const field = () => {
    const target = new EventTarget();
    let blurred = 0;
    return Object.assign(target, {
      blur: () => void blurred++,
      blurs: () => blurred,
    }) as unknown as HTMLElement & { blurs: () => number };
  };

  test("resolves at once when the blur committed synchronously", async () => {
    let composing = true;
    const input = field();
    input.blur = () => {
      composing = false;
    };
    let settled = false;
    void commitTextComposition(input, () => composing).then(
      () => (settled = true),
    );
    await Promise.resolve();
    expect(settled).toBe(true);
  });

  test("waits for compositionend when the IME commits after the blur", async () => {
    jest.useFakeTimers();
    try {
      const input = field();
      let settled = false;
      void commitTextComposition(input, () => true).then(
        () => (settled = true),
      );
      expect(input.blurs()).toBe(1);
      jest.advanceTimersByTime(COMPOSITION_COMMIT_TIMEOUT_MS - 1);
      await Promise.resolve();
      expect(settled).toBe(false);
      input.dispatchEvent(new Event("compositionend"));
      await Promise.resolve();
      expect(settled).toBe(true);
      // The timeout was cleared with the listener.
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("sends what is there when the IME never ends the composition", async () => {
    jest.useFakeTimers();
    try {
      const input = field();
      let settled = false;
      void commitTextComposition(input, () => true).then(
        () => (settled = true),
      );
      jest.advanceTimersByTime(COMPOSITION_COMMIT_TIMEOUT_MS);
      await Promise.resolve();
      expect(settled).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

test("the test reset leaves no draft scope behind", () => {
  activateTerminalComposerDraftScope("other", 9);
  const key = terminalComposerDraftKey("fresh", 1, "pane");
  writeTerminalComposerDraft(key, "kept out by the scope");
  expect(readTerminalComposerDraft(key)).toBe("");
  resetTerminalComposerForTest();
  writeTerminalComposerDraft(key, "draft");
  expect(readTerminalComposerDraft(key)).toBe("draft");
  resetTerminalComposerForTest();
  expect(terminalComposerDraftCount()).toBe(0);
});

test("PartialSubmissionError and server [partial_submission] keep the draft cleared so retries never double-paste", async () => {
  resetTerminalComposerForTest();
  const key = terminalComposerDraftKey("conn", 1, "pane-partial");
  writeTerminalComposerDraft(key, "hello world");
  await expect(
    submitTerminalComposerDraft(key, "hello world", async () => {
      throw new PartialSubmissionError("terminal closed before Enter");
    }),
  ).rejects.toThrow("terminal closed before Enter");
  expect(readTerminalComposerDraft(key)).toBe("");

  const key2 = terminalComposerDraftKey("conn", 1, "pane-partial-rpc");
  writeTerminalComposerDraft(key2, "second prompt");
  await expect(
    submitTerminalComposerDraft(key2, "second prompt", async () => {
      throw new Error("[partial_submission] terminal closed before Enter");
    }),
  ).rejects.toBeInstanceOf(PartialSubmissionError);
  expect(readTerminalComposerDraft(key2)).toBe("");
  const key3 = terminalComposerDraftKey("conn", 1, "pane-uncertain-delivery");
  const fileA = new File(["png"], "a.png", { type: "image/png" });
  writeTerminalComposerDraft(key3, "post-wire timeout");
  await uploadTerminalComposerImages(
    key3,
    [fileA],
    async () => "/tmp/a.png",
    (target, path) => insertIntoTerminalComposerDraft(target, path),
  );
  const draftWithImage = readTerminalComposerDraft(key3);
  expect(readComposerImages(key3)).toHaveLength(1);
  await expect(
    submitTerminalComposerDraft(key3, draftWithImage, async () => {
      throw new BridgeError("disconnected", "Connection lost", true);
    }),
  ).rejects.toBeInstanceOf(UncertainSubmissionError);
  // Active draft is cleared, uncertain state retains both text and images.
  expect(readTerminalComposerDraft(key3)).toBe("");
  expect(readComposerImages(key3)).toHaveLength(0);
  const held = readUncertainComposerSubmission(key3);
  expect(held?.draft).toBe(draftWithImage);
  expect(held?.images).toHaveLength(1);
  expect(held?.images[0]?.path).toBe("/tmp/a.png");
  // New submissions are blocked until the uncertain submission is reconciled.
  writeTerminalComposerDraft(key3, "retry attempt");
  let retried = false;
  await expect(
    submitTerminalComposerDraft(key3, "retry attempt", async () => {
      retried = true;
    }),
  ).resolves.toBe(false);
  expect(retried).toBe(false);
  // Explicit restore brings the uncertain draft + images back cleanly.
  expect(restoreUncertainComposerSubmission(key3)).toBe(true);
  expect(readUncertainComposerSubmission(key3)).toBeNull();
  expect(readTerminalComposerDraft(key3)).toBe(
    `${draftWithImage}retry attempt`,
  );
  expect(readComposerImages(key3)).toHaveLength(1);
  expect(readComposerImages(key3)[0]?.path).toBe("/tmp/a.png");

  // Explicit dismiss discards uncertain draft and allows subsequent sends.
  const key4 = terminalComposerDraftKey("conn", 1, "pane-uncertain-dismiss");
  writeTerminalComposerDraft(key4, "maybe sent");
  await expect(
    submitTerminalComposerDraft(key4, "maybe sent", async () => {
      throw new BridgeError("connection_changed", "Connection replaced", true);
    }),
  ).rejects.toBeInstanceOf(UncertainSubmissionError);
  expect(readUncertainComposerSubmission(key4)?.draft).toBe("maybe sent");
  dismissUncertainComposerSubmission(key4);
  expect(readUncertainComposerSubmission(key4)).toBeNull();

  // Round 2 #7c: direct dictation preservation never overwrites an existing held draft + images.
  const key5 = terminalComposerDraftKey("conn", 1, "pane-5");
  writeTerminalComposerDraft(key5, "draft with image");
  await uploadTerminalComposerImages(
    key5,
    [new File(["x"], "a.png", { type: "image/png" })],
    async () => "/tmp/a.png",
    (target, path) => insertIntoTerminalComposerDraft(target, path),
  );
  await expect(
    submitTerminalComposerDraft(
      key5,
      readTerminalComposerDraft(key5),
      async () => {
        throw new UncertainSubmissionError();
      },
    ),
  ).rejects.toBeInstanceOf(UncertainSubmissionError);
  preserveUncertainComposerSubmission(key5, "dictated text");
  const held5 = readUncertainComposerSubmission(key5);
  expect(held5?.draft).toContain("draft with image");
  expect(held5?.draft).toContain("dictated text");
  expect(held5?.images.length).toBe(1);
  expect(held5?.images[0]?.path).toBe("/tmp/a.png");
  dismissUncertainComposerSubmission(key5);

  // Round 3 P2-3: Agent View Restore remaps colliding image refs so neither image is dropped.
  const key6 = terminalComposerDraftKey("conn", 1, "agent-restore-images");
  writeTerminalComposerDraft(key6, "first");
  await uploadTerminalComposerImages(
    key6,
    [new File(["a"], "a.png", { type: "image/png" })],
    async () => "/tmp/a.png",
    (target, _path, image) =>
      insertIntoTerminalComposerDraft(target, composerImageToken(image.ref)),
    false,
  );
  await expect(
    submitTerminalComposerDraft(
      key6,
      readTerminalComposerDraft(key6),
      async () => {
        throw new UncertainSubmissionError();
      },
    ),
  ).rejects.toBeInstanceOf(UncertainSubmissionError);
  writeTerminalComposerDraft(key6, "second");
  await uploadTerminalComposerImages(
    key6,
    [new File(["b"], "b.png", { type: "image/png" })],
    async () => "/tmp/b.png",
    (target, _path, image) =>
      insertIntoTerminalComposerDraft(target, composerImageToken(image.ref)),
    false,
  );
  expect(restoreUncertainComposerSubmission(key6)).toBe(true);
  const serialized = promptForSend(
    readTerminalComposerDraft(key6),
    readComposerImages(key6),
  );
  expect(serialized).toEqual({
    text: "first [Image #1] second [Image #2] ",
    images: [{ path: "/tmp/a.png" }, { path: "/tmp/b.png" }],
  });

  // Round 3 P2-4: concurrent dictation + composer uncertain failures merge instead of overwriting,
  // and recordActiveUncertainComposerSubmission marks the key synchronously before queue advance.
  const key7 = terminalComposerDraftKey("conn", 1, "concurrent-uncertain");
  writeTerminalComposerDraft(key7, "typed");
  let sawSyncHold = false;
  await expect(
    submitTerminalComposerDraft(key7, "typed", async () => {
      preserveUncertainComposerSubmission(key7, "spoken");
      recordActiveUncertainComposerSubmission(key7);
      sawSyncHold = readUncertainComposerSubmission(key7) !== null;
      throw new UncertainSubmissionError();
    }),
  ).rejects.toBeInstanceOf(UncertainSubmissionError);
  expect(sawSyncHold).toBe(true);
  const held7 = readUncertainComposerSubmission(key7);
  expect(held7?.draft).toBe("spoken\ntyped");
  dismissUncertainComposerSubmission(key7);
});

test("control-only non-empty composer text never sends a bare Enter", () => {
  expect(terminalComposerSend("pane-1", "\x07\x1b", true)).toEqual({
    kind: "type",
    text: "",
    enter: false,
    request: {
      method: "pane.send_input",
      params: {
        pane_id: "pane-1",
        text: "",
        keys: [],
        paste: false,
      },
    },
  });
  expect(terminalComposerSend("pane-1", "", true)).toEqual({
    kind: "type",
    text: "",
    enter: true,
    request: {
      method: "pane.send_input",
      params: {
        pane_id: "pane-1",
        text: "",
        keys: ["enter"],
        paste: false,
      },
    },
  });
});

test("Round 4 P2-B: in-flight image upload uses renumbered live ref after Restore", async () => {
  const key = terminalComposerDraftKey("conn", 1, "r4-p2b-upload-restore");
  writeTerminalComposerDraft(key, "held");
  await uploadTerminalComposerImages(
    key,
    [new File(["a"], "a.png", { type: "image/png" })],
    async () => "/tmp/a.png",
    (target, _path, image) =>
      insertIntoTerminalComposerDraft(target, composerImageToken(image.ref)),
    false,
  );
  await expect(
    submitTerminalComposerDraft(
      key,
      readTerminalComposerDraft(key),
      async () => {
        throw new UncertainSubmissionError();
      },
    ),
  ).rejects.toBeInstanceOf(UncertainSubmissionError);

  // Start a new upload whose ref could collide with a restored ref; Restore runs
  // while the upload is still in flight and renumbers the pending image entry.
  let releaseUpload!: (path: string) => void;
  const uploadPromise = uploadTerminalComposerImages(
    key,
    [new File(["b"], "b.png", { type: "image/png" })],
    () =>
      new Promise<string>((resolve) => {
        releaseUpload = resolve;
      }),
    (target, _path, image) =>
      insertIntoTerminalComposerDraft(target, composerImageToken(image.ref)),
    false,
  );
  // Restore merges held [Image #1] with the pending upload before upload resolves.
  expect(restoreUncertainComposerSubmission(key)).toBe(true);
  releaseUpload("/tmp/b.png");
  await uploadPromise;

  const imgs = readComposerImages(key);
  expect(imgs.map((i) => i.ref)).toEqual([1, 2]);
  expect(imgs.map((i) => i.path)).toEqual(["/tmp/a.png", "/tmp/b.png"]);
  const serialized = promptForSend(readTerminalComposerDraft(key), imgs);
  expect(serialized.images).toEqual([
    { path: "/tmp/a.png" },
    { path: "/tmp/b.png" },
  ]);
  expect(serialized.text).toContain("[Image #1]");
  expect(serialized.text).toContain("[Image #2]");
});

test("Round 4 P2-C: persistent draft keys preserve uncertain submissions and pre-dispatch restores across connection switches", async () => {
  const { routeComposerDrafts } = await import("./composerPersistence");
  const makeLease = (connectionId: string) =>
    ({
      connectionId,
      generation: 1,
      serverRuntimeGeneration: 1,
      isCurrent: () => true,
      call: async () => ({}),
    }) as never;
  const hello = {
    principal: { kind: "local" as const },
    capabilities: { prompt_drafts: true },
  } as never;
  const alphaPane = {
    pane_id: "pane-alpha",
    terminal_id: "term-1",
    terminal_created_ms: 1000,
  } as never;
  const betaPane = {
    pane_id: "pane-beta",
    terminal_id: "term-2",
    terminal_created_ms: 2000,
  } as never;

  routeComposerDrafts(hello, makeLease("alpha"), 1, [alphaPane], true);
  activateTerminalComposerDraftScope("alpha", 1);
  const persistent = terminalComposerDraftKey("alpha", 1, "pane-alpha");
  expect(persistent.startsWith("draft:")).toBe(true);
  const ephemeral = terminalComposerDraftKey("alpha", 1, "ephemeral-pane");

  writeTerminalComposerDraft(persistent, "important prompt");
  preserveUncertainComposerSubmission(ephemeral, "ephemeral uncertain");

  let failUncertain!: (err: unknown) => void;
  const inFlight = submitTerminalComposerDraft(
    persistent,
    "important prompt",
    () =>
      new Promise<void>((_resolve, reject) => {
        failUncertain = reject;
      }),
  );
  // Switch connection alpha -> beta while persistent submission is in flight.
  routeComposerDrafts(hello, makeLease("beta"), 2, [betaPane], true);
  activateTerminalComposerDraftScope("beta", 1);
  expect(readUncertainComposerSubmission(ephemeral)).toBeNull();

  // Uncertain error arrives while beta is active -> still preserved on persistent key!
  failUncertain(new UncertainSubmissionError());
  await expect(inFlight).rejects.toBeInstanceOf(UncertainSubmissionError);
  expect(readUncertainComposerSubmission(persistent)?.draft).toBe(
    "important prompt",
  );

  // Switch back beta -> alpha: preserved uncertain submission can be restored!
  routeComposerDrafts(hello, makeLease("alpha"), 3, [alphaPane], true);
  activateTerminalComposerDraftScope("alpha", 1);
  expect(restoreUncertainComposerSubmission(persistent)).toBe(true);
  expect(readTerminalComposerDraft(persistent)).toBe("important prompt");

  // Also test pre-dispatch failure after alpha -> beta switch: draft restores cleanly.
  let failPreDispatch!: (err: unknown) => void;
  const preDispatch = submitTerminalComposerDraft(
    persistent,
    "important prompt",
    () =>
      new Promise<void>((_resolve, reject) => {
        failPreDispatch = reject;
      }),
  );
  routeComposerDrafts(hello, makeLease("beta"), 4, [betaPane], true);
  activateTerminalComposerDraftScope("beta", 1);
  failPreDispatch(new Error("pre-dispatch offline"));
  await expect(preDispatch).rejects.toThrow("pre-dispatch offline");
  expect(readTerminalComposerDraft(persistent)).toBe("important prompt");
  clearTerminalComposerDraft(persistent);
});

test("Round 5 F5/F6/F8/F18: persistent submissions stay serialized across switches, uploads complete across switches, Codex image tokens survive, and inactive restore is a no-op", async () => {
  const { routeComposerDrafts } = await import("./composerPersistence");
  const makeLease = (connectionId: string) =>
    ({
      connectionId,
      generation: 1,
      serverRuntimeGeneration: 1,
      isCurrent: () => true,
      call: async () => ({}),
    }) as never;
  const hello = {
    principal: { kind: "local" as const },
    capabilities: { prompt_drafts: true },
  } as never;
  const alphaPane = {
    pane_id: "pane-alpha",
    terminal_id: "term-r5",
    terminal_created_ms: 5000,
  } as never;
  const betaPane = {
    pane_id: "pane-beta",
    terminal_id: "term-beta",
    terminal_created_ms: 6000,
  } as never;

  routeComposerDrafts(hello, makeLease("alpha"), 1, [alphaPane], true);
  activateTerminalComposerDraftScope("alpha", 1);
  const persistent = terminalComposerDraftKey("alpha", 1, "pane-alpha");

  // Finding 5: overlapping submission after alpha -> beta -> alpha must be rejected/serialized.
  let releaseFirst!: () => void;
  const firstSubmit = submitTerminalComposerDraft(
    persistent,
    "first",
    () =>
      new Promise<void>((r) => {
        releaseFirst = r;
      }),
  );
  routeComposerDrafts(hello, makeLease("beta"), 2, [betaPane], true);
  activateTerminalComposerDraftScope("beta", 1);
  routeComposerDrafts(hello, makeLease("alpha"), 3, [alphaPane], true);
  activateTerminalComposerDraftScope("alpha", 1);
  expect(terminalComposerSubmissionPending(persistent)).toBe(true);
  let secondCalled = false;
  await submitTerminalComposerDraft(persistent, "second", async () => {
    secondCalled = true;
  });
  expect(secondCalled).toBe(false);
  releaseFirst();
  await firstSubmit;
  expect(terminalComposerSubmissionPending(persistent)).toBe(false);

  // Finding 6: persistent image upload completes after switching alpha -> beta.
  let releaseUpload!: (path: string) => void;
  const uploadP = uploadTerminalComposerImages(
    persistent,
    [new File(["x"], "a.png", { type: "image/png" })],
    () =>
      new Promise<string>((r) => {
        releaseUpload = r;
      }),
    (target, _path, image) =>
      insertIntoTerminalComposerDraft(target, composerImageToken(image.ref)),
    false,
  );
  routeComposerDrafts(hello, makeLease("beta"), 4, [betaPane], true);
  activateTerminalComposerDraftScope("beta", 1);
  releaseUpload("/tmp/r5.png");
  await uploadP;
  expect(readComposerImages(persistent).map((i) => i.path)).toEqual([
    "/tmp/r5.png",
  ]);
  clearTerminalComposerDraft(persistent);

  // Finding 8: Codex `[image 1 12x12]` token survives restore/preserve checks.
  routeComposerDrafts(hello, makeLease("alpha"), 5, [alphaPane], true);
  activateTerminalComposerDraftScope("alpha", 1);
  writeTerminalComposerDraft(persistent, "check [image 1 12x12]");
  const codexImg = {
    id: "codex-1",
    ref: 1,
    path: "/tmp/codex.png",
    file: new File(["c"], "codex.png", { type: "image/png" }),
  };
  preserveUncertainComposerSubmission(persistent, "check [image 1 12x12]", [
    codexImg,
  ]);
  // Finding 18: calling restore while key is INACTIVE must be a safe no-op!
  routeComposerDrafts(hello, makeLease("beta"), 6, [betaPane], true);
  activateTerminalComposerDraftScope("beta", 1);
  expect(restoreUncertainComposerSubmission(persistent)).toBe(false);
  expect(readUncertainComposerSubmission(persistent)?.draft).toBe(
    "check [image 1 12x12]",
  );
  // Switching back to alpha lets restore succeed and keeps the Codex image!
  routeComposerDrafts(hello, makeLease("alpha"), 7, [alphaPane], true);
  activateTerminalComposerDraftScope("alpha", 1);
  writeTerminalComposerDraft(persistent, "");
  expect(restoreUncertainComposerSubmission(persistent)).toBe(true);
  expect(readComposerImages(persistent).map((i) => i.path)).toEqual([
    "/tmp/codex.png",
  ]);
  clearTerminalComposerDraft(persistent);
});

test("Round 6 P3: colliding Codex [image N WxH] placeholders preserve syntax and dimensions on restore merge", () => {
  activateTerminalComposerDraftScope("alpha", 1);
  const key = terminalComposerDraftKey("alpha", 1, "pane-codex-merge");
  preserveUncertainComposerSubmission(key, "first [Image #1]", [
    {
      id: "first-1",
      ref: 1,
      path: "/tmp/first.png",
      file: new File(["a"], "first.png", { type: "image/png" }),
    },
  ]);
  writeTerminalComposerDraft(key, "second [image 1 42x87]");
  setComposerImages(key, [
    {
      id: "second-1",
      ref: 1,
      path: "/tmp/second.png",
      file: new File(["b"], "second.png", { type: "image/png" }),
    },
  ]);
  expect(restoreUncertainComposerSubmission(key)).toBe(true);
  expect(readTerminalComposerDraft(key)).toBe(
    "first [Image #1]second [image 2 42x87]",
  );
  expect(readComposerImages(key).map((i) => i.ref)).toEqual([1, 2]);
  clearTerminalComposerDraft(key);
});

test("Round 6 P2 #8: historical image previews revoke evicted and cleared object URLs without leaking", async () => {
  const { attachDraftImages, draftPromptImages } = await import(
    "./components/promptEditor/draftImages"
  );
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const liveUrls = new Set<string>();
  let seq = 0;
  URL.createObjectURL = (() => {
    const id = `blob:test-${++seq}`;
    liveUrls.add(id);
    return id;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    liveUrls.delete(url);
  }) as typeof URL.revokeObjectURL;
  try {
    activateTerminalComposerDraftScope("alpha", 1);
    const key = terminalComposerDraftKey("alpha", 1, "pane-url-leak");
    const images = draftPromptImages(key);
    // Attach 65 images (> HISTORY_PER_PANE = 30), recalling historical
    // placeholders after each send/clear so history eviction must revoke them.
    for (let i = 1; i <= 65; i++) {
      const file = new File([`img-${i}`], `img-${i}.png`, {
        type: "image/png",
      });
      await attachDraftImages(
        key,
        [file],
        async () => `/tmp/img-${i}.png`,
        () => null,
        true,
      );
      clearTerminalComposerDraft(key);
      // Recall the historical placeholder to exercise composerImageUrl().
      const url = images.pasted(i, `[Image #${i}]`);
      expect(url).not.toBeNull();
      // Live URLs stay strictly bounded even while recalling across 65 images.
      expect(liveUrls.size).toBeLessThanOrEqual(30);
    }
    // Clearing the draft leaves zero retained object URLs.
    clearTerminalComposerDraft(key);
    expect(liveUrls.size).toBe(0);
    expect(readComposerImages(key)).toEqual([]);
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});
