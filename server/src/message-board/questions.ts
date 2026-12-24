import type { MessageQuestion } from "../../../shared/protocol/generated";

/** The answers to a message's questions, by question id. */
export type MessageAnswers = Record<string, string | string[]>;

type Fail = (message: string) => never;

function text(
  value: unknown,
  name: string,
  max: number,
  fail: Fail,
  required = true,
): string {
  if (
    typeof value !== "string" ||
    value.length > max ||
    (required && !value.trim())
  )
    return fail(`invalid ${name}`);
  return value;
}

function record(value: unknown, allowed: string[], fail: Fail) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("expected an object");
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(`unknown question field ${key}`);
  return value as Record<string, unknown>;
}

export function parseQuestions(value: unknown, fail: Fail): MessageQuestion[] {
  if (!Array.isArray(value) || !value.length || value.length > 20)
    return fail("questions must be a list of 1 to 20");
  const ids = new Set<string>();
  return value.map((entry, index) => {
    const q = record(
      entry,
      ["id", "prompt", "detail", "type", "options", "other", "optional"],
      fail,
    );
    const id = text(q.id ?? `q${index + 1}`, "question id", 64, fail);
    if (ids.has(id)) fail("question ids must be unique");
    ids.add(id);
    const type = q.type ?? (q.options === undefined ? "text" : "single");
    if (type !== "single" && type !== "multiple" && type !== "text")
      return fail("question type must be single, multiple or text");
    for (const name of ["other", "optional"])
      if (q[name] !== undefined && typeof q[name] !== "boolean")
        fail(`invalid ${name}`);
    const question: MessageQuestion = {
      id,
      type,
      prompt: text(q.prompt, "question prompt", 1000, fail),
    };
    if (q.detail !== undefined)
      question.detail = text(q.detail, "question detail", 4000, fail, false);
    if (q.optional) question.optional = true;
    if (type === "text") {
      if (q.options !== undefined) fail("text questions take no options");
      return question;
    }
    if (!Array.isArray(q.options) || !q.options.length || q.options.length > 20)
      return fail("choice questions need 1 to 20 options");
    const labels = new Set<string>();
    question.options = q.options.map((option) => {
      const o =
        typeof option === "string"
          ? { label: option }
          : record(option, ["label", "description"], fail);
      const label = text(o.label, "option label", 200, fail);
      if (labels.has(label)) fail("option labels must be unique");
      labels.add(label);
      return "description" in o && o.description !== undefined
        ? {
            label,
            description: text(
              o.description,
              "option description",
              1000,
              fail,
              false,
            ),
          }
        : { label };
    });
    if (q.other) question.other = true;
    return question;
  });
}

/** Check a reply against its questions, so an agent never reads a half answer. */
export function parseAnswers(
  questions: MessageQuestion[],
  reply: string,
  fail: Fail,
): MessageAnswers {
  let value: unknown;
  try {
    value = JSON.parse(reply);
  } catch {
    return fail("the answers must be a JSON object");
  }
  const given = record(
    value,
    questions.map((q) => q.id),
    fail,
  );
  const answers: MessageAnswers = {};
  for (const q of questions) {
    const answer = given[q.id];
    const empty =
      answer === undefined ||
      (typeof answer === "string" && !answer.trim()) ||
      (Array.isArray(answer) && !answer.length);
    if (empty) {
      if (!q.optional) fail(`question ${q.id} is not answered`);
      continue;
    }
    const allowed = (item: unknown): string => {
      const picked = text(item, `answer to ${q.id}`, 4096, fail);
      if (
        q.type !== "text" &&
        !q.other &&
        !q.options?.some((o) => o.label === picked)
      )
        fail(`answer to ${q.id} is not one of its options`);
      return picked;
    };
    if (q.type === "multiple") {
      if (!Array.isArray(answer) || answer.length > 21)
        return fail(`answer to ${q.id} must be a list`);
      answers[q.id] = [...new Set(answer.map(allowed))];
    } else answers[q.id] = allowed(answer);
  }
  return answers;
}
