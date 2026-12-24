import { describe, expect, test } from "bun:test";
import type { BoardMessage, MessageQuestion } from "../../shared/messageBoard";
import { parseAnswers } from "../../server/src/message-board/questions";
import { isAbsoluteMarkdownUrl } from "./components/markdown";
import {
  answersComplete,
  buildAnswersReply,
  buildPageReply,
  EMPTY_ANSWER,
  formatReply,
  isAnswerable,
  MESSAGE_PAGE_REPLY_MAX_LENGTH,
  pickOption,
  pickOther,
  takesTextReply,
} from "./messageReply";

const single: MessageQuestion = {
  id: "db",
  type: "single",
  prompt: "Which database?",
  options: [{ label: "SQLite" }, { label: "Postgres" }],
  other: true,
};
const multiple: MessageQuestion = {
  id: "os",
  type: "multiple",
  prompt: "Which systems?",
  options: [{ label: "Linux" }, { label: "macOS" }],
  other: true,
};
const note: MessageQuestion = {
  id: "note",
  type: "text",
  prompt: "Anything else?",
  optional: true,
};
const questions = [single, multiple, note];
const fail = (message: string): never => {
  throw new Error(message);
};

describe("answering questions", () => {
  test("is complete once every required question has an answer", () => {
    expect(answersComplete(questions, {})).toBe(false);
    const db = pickOption(single, EMPTY_ANSWER, "SQLite", true);
    expect(answersComplete(questions, { db })).toBe(false);
    const os = pickOption(multiple, EMPTY_ANSWER, "Linux", true);
    expect(answersComplete(questions, { db, os })).toBe(true);
    expect(
      answersComplete([{ ...note, optional: undefined }], {
        note: { ...EMPTY_ANSWER, text: "  " },
      }),
    ).toBe(false);
  });

  test("a ticked but blank other entry is not an answer", () => {
    const db = pickOther(single, EMPTY_ANSWER, true);
    expect(answersComplete([single], { db })).toBe(false);
    expect(answersComplete([{ ...single, optional: true }], { db })).toBe(
      false,
    );
    expect(answersComplete([single], { db: { ...db, text: "Redis" } })).toBe(
      true,
    );
  });

  test("a single choice holds either an option or the other entry", () => {
    const other = pickOther(
      single,
      pickOption(single, EMPTY_ANSWER, "SQLite", true),
      true,
    );
    expect(other).toEqual({ picked: [], other: true, text: "" });
    expect(pickOption(single, other, "Postgres", true)).toEqual({
      picked: ["Postgres"],
      other: false,
      text: "",
    });
  });

  test("builds a reply the server accepts, options in the agent's order", () => {
    const os = {
      ...pickOption(
        multiple,
        pickOption(multiple, EMPTY_ANSWER, "macOS", true),
        "Linux",
        true,
      ),
      other: true,
      text: " BSD ",
    };
    // Text typed for "other" does not count once an option is chosen instead.
    const db = { picked: ["Postgres"], other: false, text: "Redis" };
    const reply = buildAnswersReply(questions, { db, os });
    const expected = { db: "Postgres", os: ["Linux", "macOS", "BSD"] };
    expect(JSON.parse(reply)).toEqual(expected);
    expect(parseAnswers(questions, reply, fail)).toEqual(expected);
  });
});

test("which messages can be answered, and how", () => {
  const message = {
    archived_at: null,
    choices: ["Yes", "No"],
  } as BoardMessage;
  expect(isAnswerable(message)).toBe(true);
  expect(isAnswerable({ ...message, reply: "Yes" })).toBe(false);
  expect(isAnswerable({ ...message, archived_at: 1 })).toBe(false);
  expect(takesTextReply(message)).toBe(true);
  expect(takesTextReply({ ...message, choices: undefined })).toBe(false);
  expect(
    takesTextReply({ ...message, choices: undefined, reply_requested: true }),
  ).toBe(true);
  // The server sets reply_requested on questions as well.
  expect(
    takesTextReply({
      ...message,
      choices: undefined,
      reply_requested: true,
      questions,
    }),
  ).toBe(false);
});

test("a page's reply must serialize and fit", () => {
  expect(buildPageReply({ a: 1 })).toEqual({ reply: '{"a":1}' });
  expect(buildPageReply(undefined)).toEqual({ problem: "invalid" });
  expect(buildPageReply({ a: 1n })).toEqual({ problem: "invalid" });
  const longest = "x".repeat(MESSAGE_PAGE_REPLY_MAX_LENGTH - 2);
  expect(buildPageReply(longest)).toHaveProperty("reply");
  expect(buildPageReply(`${longest}x`)).toEqual({ problem: "too_long" });
});

test("recorded replies read as labelled answers", () => {
  expect(formatReply({})).toEqual([]);
  expect(formatReply({ reply: '{"a":1}' })).toEqual([{ values: ['{"a":1}'] }]);
  expect(
    formatReply({
      questions,
      reply: '{"db":"SQLite","os":["Linux","BSD"]}',
    }),
  ).toEqual([
    { label: "Which database?", values: ["SQLite"] },
    { label: "Which systems?", values: ["Linux", "BSD"] },
    { label: "Anything else?", values: [] },
  ]);
  expect(
    formatReply({ has_html: true, reply: '{"size":3,"tags":["a",{"b":1}]}' }),
  ).toEqual([
    { label: "size", values: ["3"] },
    { label: "tags", values: ["a", '{"b":1}'] },
  ]);
  expect(formatReply({ has_html: true, reply: '"ok"' })).toEqual([
    { values: ["ok"] },
  ]);
  expect(formatReply({ has_html: true, reply: "not json" })).toEqual([
    { values: ["not json"] },
  ]);
});

test("standalone Markdown keeps only absolute URLs", () => {
  for (const url of ["https://a.test/x", "HTTP://a.test", "mailto:a@b.test"])
    expect(isAbsoluteMarkdownUrl(url)).toBe(true);
  for (const url of ["x.png", "/api/files", "//a.test", "https:x", "../a"])
    expect(isAbsoluteMarkdownUrl(url)).toBe(false);
});
