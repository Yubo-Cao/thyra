import { useEffect, useRef, useState } from "react";
import type { BoardMessage } from "../../../shared/messageBoard";
import { bridge } from "../api";
import { t } from "../i18n";
import {
  buildPageReply,
  isAnswerable,
  MESSAGE_PAGE_BOOTSTRAP,
} from "../messageReply";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import "./MessagePage.css";

type Props = {
  message: BoardMessage;
  onReply: (id: string, text: string) => Promise<void>;
};

/** Opens the page an agent sent with a message. */
export function MessagePageButton(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <div className="message-page-open">
      <Button variant="secondary" onClick={() => setOpen(true)}>
        {t("Open page")}
      </Button>
      {open ? (
        <MessagePageDialog {...props} onClose={() => setOpen(false)} />
      ) : null}
    </div>
  );
}

function MessagePageDialog({
  message,
  onReply,
  onClose,
}: Props & { onClose: () => void }) {
  const { id } = message;
  const frame = useRef<HTMLIFrameElement>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
  // Set at once, before React renders: a page may call reply twice in a row.
  const replied = useRef(false);

  useEffect(() => {
    let current = true;
    bridge.call("message_board.get", { id }).then(
      (full: BoardMessage) => {
        if (current) setHtml(full.html ?? "");
      },
      (cause: unknown) => {
        if (current)
          setError(cause instanceof Error ? cause.message : String(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [id]);

  const answerable = isAnswerable(message);
  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      // The page's origin is opaque, so its window is what identifies it.
      if (!event.source || event.source !== frame.current?.contentWindow)
        return;
      if (event.data?.type !== "thyra-card-reply") return;
      if (!answerable || replied.current) return;
      const built = buildPageReply(event.data.value);
      if ("problem" in built) {
        setError(
          built.problem === "too_long"
            ? t("The page's answer is too long")
            : t("The page's answer is empty or cannot be sent"),
        );
        return;
      }
      replied.current = true;
      setError("");
      setStatus("sending");
      try {
        await onReply(id, built.reply);
        setStatus("sent");
      } catch (cause) {
        // Nothing was recorded: let the page try again.
        replied.current = false;
        setStatus("idle");
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [id, answerable, onReply]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={message.title}
      size="lg"
      className="message-page-dialog"
      bodyClassName="message-page-body"
    >
      {error ? (
        <div role="alert" className="message-board-error">
          {error}
        </div>
      ) : null}
      {status === "idle" ? null : (
        <div role="status">
          {status === "sent" ? t("Answer sent") : t("Sending answer")}
        </div>
      )}
      {html === null ? (
        error ? null : (
          <p role="status">{t("Loading page")}</p>
        )
      ) : (
        // Never allow-same-origin: it would hand the page this session.
        <iframe
          ref={frame}
          className="message-page-frame"
          title={message.title}
          sandbox="allow-scripts allow-forms allow-popups"
          referrerPolicy="no-referrer"
          srcDoc={MESSAGE_PAGE_BOOTSTRAP + html}
        />
      )}
    </Dialog>
  );
}
