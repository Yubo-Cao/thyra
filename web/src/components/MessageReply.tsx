import { useId, useState } from "react";
import type {
  BoardMessage,
  MessageQuestion,
} from "../../../shared/messageBoard";
import { t } from "../i18n";
import {
  type AnswerDraft,
  type AnswerDrafts,
  answersComplete,
  buildAnswersReply,
  EMPTY_ANSWER,
  formatReply,
  isAnswerable,
  MESSAGE_ANSWER_MAX_LENGTH,
  pickOption,
  pickOther,
  takesTextReply,
} from "../messageReply";
import { Button } from "./ui/Button";
import { Checkbox } from "./ui/Checkbox";
import { Radio } from "./ui/Radio";
import { TextArea } from "./ui/TextArea";
import "./MessageReply.css";

type ReplyHandler = (id: string, text: string) => Promise<void>;

// Unsent answers by message id, so closing the inbox does not lose them.
const textDrafts = new Map<string, string>();
const answerDrafts = new Map<string, AnswerDrafts>();

/** The answer a message asks for, or the one it already has. */
export function MessageReply({
  message,
  onReply,
}: {
  message: BoardMessage;
  onReply: ReplyHandler;
}) {
  if (message.reply !== undefined) return <RecordedReply message={message} />;
  if (!isAnswerable(message)) return null;
  if (message.questions?.length)
    return (
      <QuestionForm
        message={message}
        questions={message.questions}
        onReply={onReply}
      />
    );
  return takesTextReply(message) ? (
    <TextReply message={message} onReply={onReply} />
  ) : null;
}

function RecordedReply({ message }: { message: BoardMessage }) {
  return (
    <section className="message-reply" aria-label={t("Your answer")}>
      <span className="message-reply-label">{t("Your answer")}</span>
      <dl className="message-reply-answers">
        {formatReply(message).map((line, index) => (
          <div key={index}>
            {line.label === undefined ? null : <dt>{line.label}</dt>}
            {line.values.length ? (
              line.values.map((value, position) => (
                <dd key={position}>{value}</dd>
              ))
            ) : (
              <dd className="message-reply-skipped">{t("Not answered")}</dd>
            )}
          </div>
        ))}
      </dl>
    </section>
  );
}

function useSendReply(message: BoardMessage, onReply: ReplyHandler) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const send = async (text: string) => {
    if (sending) return;
    setSending(true);
    setError("");
    try {
      await onReply(message.id, text);
      textDrafts.delete(message.id);
      answerDrafts.delete(message.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSending(false);
    }
  };
  return { sending, error, send };
}

function SendRow({
  sending,
  error,
  disabled,
}: {
  sending: boolean;
  error: string;
  disabled: boolean;
}) {
  return (
    <>
      {error ? (
        <div role="alert" className="message-board-error">
          {error}
        </div>
      ) : null}
      <Button
        type="submit"
        variant="primary"
        className="message-reply-send"
        disabled={disabled || sending}
      >
        {sending ? t("Sending answer") : t("Send answer")}
      </Button>
    </>
  );
}

function TextReply({
  message,
  onReply,
}: {
  message: BoardMessage;
  onReply: ReplyHandler;
}) {
  const [text, setText] = useState(() => textDrafts.get(message.id) ?? "");
  const { sending, error, send } = useSendReply(message, onReply);
  return (
    <form
      className="message-reply"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) void send(text.trim());
      }}
    >
      {message.choices?.length ? (
        <div className="message-reply-choices">
          {message.choices.map((choice, index) => (
            <Button
              key={index}
              variant="secondary"
              disabled={sending}
              onClick={() => void send(choice)}
            >
              {choice}
            </Button>
          ))}
        </div>
      ) : null}
      <TextArea
        fullWidth
        rows={2}
        label={message.choices?.length ? t("Other answer") : t("Your answer")}
        aria-label={t("Your answer to {title}", { title: message.title })}
        value={text}
        maxLength={MESSAGE_ANSWER_MAX_LENGTH}
        disabled={sending}
        onValueChange={(value) => {
          setText(value);
          textDrafts.set(message.id, value);
        }}
      />
      <SendRow sending={sending} error={error} disabled={!text.trim()} />
    </form>
  );
}

function QuestionForm({
  message,
  questions,
  onReply,
}: {
  message: BoardMessage;
  questions: MessageQuestion[];
  onReply: ReplyHandler;
}) {
  const [drafts, setDrafts] = useState<AnswerDrafts>(
    () => answerDrafts.get(message.id) ?? {},
  );
  const { sending, error, send } = useSendReply(message, onReply);
  const complete = answersComplete(questions, drafts);
  return (
    <form
      className="message-reply"
      onSubmit={(event) => {
        event.preventDefault();
        if (complete) void send(buildAnswersReply(questions, drafts));
      }}
    >
      {questions.map((question) => (
        <QuestionField
          key={question.id}
          question={question}
          draft={drafts[question.id] ?? EMPTY_ANSWER}
          disabled={sending}
          onChange={(draft) => {
            const next = { ...drafts, [question.id]: draft };
            setDrafts(next);
            answerDrafts.set(message.id, next);
          }}
        />
      ))}
      <SendRow sending={sending} error={error} disabled={!complete} />
    </form>
  );
}

function QuestionField({
  question,
  draft,
  disabled,
  onChange,
}: {
  question: MessageQuestion;
  draft: AnswerDraft;
  disabled: boolean;
  onChange: (draft: AnswerDraft) => void;
}) {
  const id = useId();
  const single = question.type === "single";
  const text = (
    <TextArea
      fullWidth
      rows={2}
      aria-labelledby={question.type === "text" ? id : undefined}
      aria-label={question.type === "text" ? undefined : t("Other answer")}
      aria-describedby={question.detail ? `${id}-detail` : undefined}
      value={draft.text}
      maxLength={MESSAGE_ANSWER_MAX_LENGTH}
      disabled={disabled}
      onValueChange={(value) => onChange({ ...draft, text: value })}
    />
  );
  return (
    <div
      className="message-reply-question"
      role={single ? "radiogroup" : "group"}
      aria-labelledby={id}
      aria-describedby={question.detail ? `${id}-detail` : undefined}
    >
      <div id={id} className="message-reply-prompt">
        {question.prompt}
        {question.optional ? (
          <span className="message-reply-label"> · {t("Optional")}</span>
        ) : null}
      </div>
      {question.detail ? (
        <div id={`${id}-detail`} className="message-reply-detail">
          {question.detail}
        </div>
      ) : null}
      {question.type === "text" ? (
        text
      ) : (
        <>
          {question.options?.map((option) =>
            single ? (
              <Radio
                key={option.label}
                name={id}
                checked={draft.picked.includes(option.label)}
                description={option.description}
                disabled={disabled}
                onSelect={() =>
                  onChange(pickOption(question, draft, option.label, true))
                }
              >
                {option.label}
              </Radio>
            ) : (
              <Checkbox
                key={option.label}
                checked={draft.picked.includes(option.label)}
                description={option.description}
                disabled={disabled}
                onChange={(picked) =>
                  onChange(pickOption(question, draft, option.label, picked))
                }
              >
                {option.label}
              </Checkbox>
            ),
          )}
          {question.other ? (
            single ? (
              <Radio
                name={id}
                checked={draft.other}
                disabled={disabled}
                onSelect={() => onChange(pickOther(question, draft, true))}
              >
                {t("Other answer")}
              </Radio>
            ) : (
              <Checkbox
                checked={draft.other}
                disabled={disabled}
                onChange={(other) =>
                  onChange(pickOther(question, draft, other))
                }
              >
                {t("Other answer")}
              </Checkbox>
            )
          ) : null}
          {draft.other ? text : null}
          {single &&
          question.optional &&
          (draft.other || draft.picked.length) ? (
            <Button
              className="message-reply-send"
              disabled={disabled}
              onClick={() => onChange({ ...draft, picked: [], other: false })}
            >
              {t("Clear choice")}
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}
