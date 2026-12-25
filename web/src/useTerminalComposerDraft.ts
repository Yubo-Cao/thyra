import { DraftSync } from "./draftSync";
import { openComposerCopy } from "./composerPersistence";
import { useEffect, useState } from "react";
import {
  applyComposerDraft,
  readTerminalComposerDraft,
  readUncertainComposerSubmission,
  subscribeTerminalComposerDraft,
  subscribeTerminalComposerSubmission,
  subscribeTerminalComposerUpload,
  subscribeUncertainComposerSubmission,
  terminalComposerSubmissionPending,
  terminalComposerUploadCount,
} from "./terminalComposer";

/** Loaded with the first terminal or agent view, even if the editor is hidden. */
export function openComposerDraft(key: string) {
  openComposerCopy(
    key,
    (clientId) =>
      new DraftSync(key, clientId, (content) =>
        applyComposerDraft(key, content),
      ),
  );
}

/**
 * A pane draft's text and its in-flight send and uploads, kept in sync with
 * the shared store: async work begun by an earlier mount (an upload, a failed
 * send restoring its text) lands in whichever editor shows the draft now.
 */
export function useTerminalComposerDraft(draftKey: string) {
  const [text, setText] = useState(() => readTerminalComposerDraft(draftKey));
  const [submissionPending, setSubmissionPending] = useState(() =>
    terminalComposerSubmissionPending(draftKey),
  );
  const [uploadCount, setUploadCount] = useState(() =>
    terminalComposerUploadCount(draftKey),
  );
  const [uncertainSubmission, setUncertainSubmission] = useState(() =>
    readUncertainComposerSubmission(draftKey),
  );
  useEffect(() => {
    setText(readTerminalComposerDraft(draftKey));
    return subscribeTerminalComposerDraft(draftKey, setText);
  }, [draftKey]);
  useEffect(() => {
    setSubmissionPending(terminalComposerSubmissionPending(draftKey));
    return subscribeTerminalComposerSubmission(draftKey, setSubmissionPending);
  }, [draftKey]);
  useEffect(() => {
    setUploadCount(terminalComposerUploadCount(draftKey));
    return subscribeTerminalComposerUpload(draftKey, setUploadCount);
  }, [draftKey]);
  useEffect(() => {
    setUncertainSubmission(readUncertainComposerSubmission(draftKey));
    return subscribeUncertainComposerSubmission(draftKey, () =>
      setUncertainSubmission(readUncertainComposerSubmission(draftKey)),
    );
  }, [draftKey]);
  return {
    text,
    setText,
    submissionPending,
    uploadCount,
    uncertainSubmission,
  };
}
