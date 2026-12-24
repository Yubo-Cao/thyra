import type { BoardMessage, MessageQuestion } from "../../shared/messageBoard";

/** Longest plain-text answer, and longest answer to one question. */
export const MESSAGE_ANSWER_MAX_LENGTH = 4096;
/** Longest answer a message's own page may send, once serialized. */
export const MESSAGE_PAGE_REPLY_MAX_LENGTH = 65536;

/** What the form holds for one question; `text` is also the "other" entry. */
export type AnswerDraft = {
  picked: string[];
  other: boolean;
  text: string;
};
export type AnswerDrafts = Record<string, AnswerDraft>;

export const EMPTY_ANSWER: AnswerDraft = {
  picked: [],
  other: false,
  text: "",
};

/** Whether the owner can still answer this message. */
export function isAnswerable(
  message: Pick<BoardMessage, "reply" | "archived_at">,
): boolean {
  return message.reply === undefined && message.archived_at === null;
}

/** Whether a message takes its answer as one plain text. */
export function takesTextReply(message: BoardMessage): boolean {
  return (
    !message.questions?.length &&
    !message.has_html &&
    (!!message.choices?.length || !!message.reply_requested)
  );
}

/** Pick an option: the only one of a single choice, or toggled in a list. */
export function pickOption(
  question: MessageQuestion,
  draft: AnswerDraft,
  label: string,
  picked: boolean,
): AnswerDraft {
  if (question.type === "single")
    return { ...draft, picked: picked ? [label] : [], other: false };
  const rest = draft.picked.filter((item) => item !== label);
  return { ...draft, picked: picked ? [...rest, label] : rest };
}

export function pickOther(
  question: MessageQuestion,
  draft: AnswerDraft,
  other: boolean,
): AnswerDraft {
  return {
    ...draft,
    other,
    picked: other && question.type === "single" ? [] : draft.picked,
  };
}

function answerOf(
  question: MessageQuestion,
  draft: AnswerDraft,
): string | string[] | undefined {
  const text = draft.text.trim();
  if (question.type === "text") return text || undefined;
  // In the order the agent listed them, not the order they were ticked.
  const picked = (question.options ?? [])
    .map((option) => option.label)
    .filter((label) => draft.picked.includes(label));
  if (draft.other && text) picked.push(text);
  if (question.type === "single") return picked[0];
  return picked.length ? picked : undefined;
}

/**
 * Whether the form can be sent: every required question has an answer, and
 * no "other" entry is ticked but left blank.
 */
export function answersComplete(
  questions: MessageQuestion[],
  drafts: AnswerDrafts,
): boolean {
  return questions.every((question) => {
    const draft = drafts[question.id] ?? EMPTY_ANSWER;
    if (question.type !== "text" && draft.other && !draft.text.trim())
      return false;
    return question.optional || answerOf(question, draft) !== undefined;
  });
}

/** The reply to a message with questions; unanswered optional ones are left out. */
export function buildAnswersReply(
  questions: MessageQuestion[],
  drafts: AnswerDrafts,
): string {
  return JSON.stringify(
    Object.fromEntries(
      questions.flatMap((question) => {
        const answer = answerOf(question, drafts[question.id] ?? EMPTY_ANSWER);
        return answer === undefined ? [] : [[question.id, answer]];
      }),
    ),
  );
}

/** Serialize what a message's page passed to `thyra.reply`. */
export function buildPageReply(
  value: unknown,
): { reply: string } | { problem: "invalid" | "too_long" } {
  let reply: string | undefined;
  try {
    reply = JSON.stringify(value);
  } catch {
    /* Cyclic values and BigInts survive postMessage but not JSON. */
  }
  if (reply === undefined) return { problem: "invalid" };
  return reply.length > MESSAGE_PAGE_REPLY_MAX_LENGTH
    ? { problem: "too_long" }
    : { reply };
}

/** One line of a recorded answer; `values` is empty when it was skipped. */
export type AnswerLine = { label?: string; values: string[] };

const readable = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value);

/** A recorded reply as labelled lines, whatever kind of message it answers. */
export function formatReply(
  message: Pick<BoardMessage, "reply" | "questions" | "has_html">,
): AnswerLine[] {
  const reply = message.reply;
  if (reply === undefined) return [];
  const plain = [{ values: [reply] }];
  if (!message.questions?.length && !message.has_html) return plain;
  let value: unknown;
  try {
    value = JSON.parse(reply);
  } catch {
    return plain;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return [
      {
        values: Array.isArray(value) ? value.map(readable) : [readable(value)],
      },
    ];
  const answers = value as Record<string, unknown>;
  const line = (label: string, answer: unknown): AnswerLine => ({
    label,
    values:
      answer === undefined
        ? []
        : Array.isArray(answer)
          ? answer.map(readable)
          : [readable(answer)],
  });
  return message.questions?.length
    ? message.questions.map((question) =>
        line(question.prompt, answers[question.id]),
      )
    : Object.entries(answers).map(([key, answer]) => line(key, answer));
}

/**
 * Gives the page `thyra.reply(value)`. The page runs in a sandbox with an
 * opaque origin, so a message to its parent is all it can do. Put first, so
 * it is there before the page's own scripts; `srcdoc` documents stay in
 * standards mode without a leading doctype.
 */
export const MESSAGE_PAGE_BOOTSTRAP =
  '<script>window.thyra={reply(value){parent.postMessage({type:"thyra-card-reply",value},"*")}};</script>';
