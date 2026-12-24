import type {
  MessageAttachment,
  MessageQuestion,
  MessageSource,
} from "./protocol/generated";

export type {
  BoardMessage,
  MessageAttachment,
  MessageBoardList,
  MessageQuestion,
  MessageSource,
} from "./protocol/generated";

/** Largest custom page an agent may send with a message. */
export const MESSAGE_HTML_MAX_BYTES = 1024 * 1024;

export type CreateBoardMessage = {
  title: string;
  body?: string;
  format?: "text" | "markdown";
  priority?: "low" | "normal" | "high";
  reply_requested?: boolean;
  choices?: string[];
  questions?: MessageQuestion[];
  html?: string;
  author_label?: string;
  source?: MessageSource;
  attachments?: MessageAttachment[];
  idempotency_key?: string;
};
export type UpdateBoardMessage = {
  id: string;
  pinned?: boolean;
  read?: boolean;
  archived?: boolean;
};
