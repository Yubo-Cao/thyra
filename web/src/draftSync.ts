import type {
  DraftTarget,
  PromptDraft,
  Events,
} from "../../shared/protocol/generated";
import type { ProtocolClient } from "./api";
import { thyraSessionStorage, type ThyraStorage } from "./browserStorage";

import { draftPrefix } from "./composerPersistence";
export type DraftContent = Pick<PromptDraft, "text" | "images">;
type Copy = DraftContent & {
  revision: number;
  updated_at: number;
  dirty: boolean;
};
const empty = (): Copy => ({
  text: "",
  images: [],
  revision: 0,
  updated_at: 0,
  dirty: false,
});

/** One tab's copy of one terminal instance. Routing can change while edits are pending. */
export class DraftSync {
  private copy = empty();
  private client: ProtocolClient | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private composing = false;
  private writing: Copy | null = null;
  private epoch = 0;
  private restored = false;
  private edited = false;

  constructor(
    private key: string,
    private clientId: string,
    private apply: (content: DraftContent) => void,
    private storage: ThyraStorage = thyraSessionStorage,
  ) {}

  private target?: DraftTarget;

  private mirror() {
    const key = draftPrefix + this.key;
    // A pending clear holds only metadata and is removed on acknowledgement.
    if (!this.copy.text && !this.copy.dirty) this.storage.removeItem(key);
    else this.storage.setItem(key, JSON.stringify(this.copy));
  }

  private restore() {
    this.restored = true;
    try {
      const raw = this.storage.getItem(draftPrefix + this.key);
      if (!raw) return;
      const saved: Copy = JSON.parse(raw);
      if (
        typeof saved.text !== "string" ||
        !Array.isArray(saved.images) ||
        !Number.isSafeInteger(saved.revision) ||
        !(saved.updated_at >= Date.now() - 30 * 86400000)
      ) {
        this.storage.removeItem(draftPrefix + this.key);
        return;
      }
      this.copy = saved;
      this.apply(saved);
    } catch {
      this.storage.removeItem(draftPrefix + this.key);
    }
  }

  async connect(client: ProtocolClient | null, target: DraftTarget) {
    this.disconnect();
    this.target = target;
    this.client = client;
    if (!this.restored) this.restore();
    if (!client) return;
    const { epoch, copy } = this;
    const revision = copy.revision;
    try {
      const remote = await client.call("draft.get", target);
      // An edit, push or save acknowledgement overtook this read. Even an
      // initially missing draft (revision zero) must not erase that change.
      if (
        epoch !== this.epoch ||
        copy !== this.copy ||
        revision !== copy.revision
      )
        return;
      // Compare edits recovered after reload by wall time. Live edits on
      // this page, including those made offline, take precedence.
      if (
        this.composing ||
        this.edited ||
        (copy.dirty && copy.updated_at > remote.updated_at)
      ) {
        copy.revision = remote.revision;
        copy.dirty = true;
        this.mirror();
        await this.flush();
      } else this.accept(remote);
    } catch {
      /* Recheck on the next connection or edit. */
    }
  }

  private accept(remote: PromptDraft) {
    const { text, images, revision, updated_at } = remote;
    this.copy = { text, images, revision, updated_at, dirty: false };
    this.mirror();
    this.apply(this.copy);
  }

  receive(remote: Events["draft.changed"]) {
    if (
      remote.client_id === this.clientId ||
      remote.revision <= this.copy.revision
    )
      return;
    if (this.copy.dirty || this.composing) {
      this.copy.revision = remote.revision;
      this.edit(this.copy);
    } else this.accept(remote);
  }

  composition(active: boolean) {
    if (this.composing === active) return;
    this.composing = active;
    if (!active && this.copy.dirty) this.schedule();
  }

  edit({ text, images }: DraftContent) {
    this.restored = true;
    this.edited = true;
    this.copy = {
      text,
      images,
      dirty: true,
      revision: this.copy.revision,
      updated_at: Date.now(),
    };
    this.mirror();
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), 300);
  }

  async flush(leaving = false) {
    const { client, target, copy, epoch } = this;
    if (
      !client ||
      !target ||
      !copy.dirty ||
      this.writing === copy ||
      (!leaving && (this.composing || this.writing))
    )
      return;
    this.writing = copy;
    clearTimeout(this.timer);
    try {
      const reply = await client.call("draft.set", {
        ...target,
        client_id: this.clientId,
        text: copy.text,
        images: copy.images,
      });
      if (epoch !== this.epoch) return;
      if (this.copy === copy && reply.revision >= copy.revision) {
        copy.dirty = false;
        this.edited = false;
        copy.updated_at = reply.updated_at;
      }
      this.copy.revision = Math.max(this.copy.revision, reply.revision);
      this.mirror();
    } catch {
      /* Keep the dirty copy for reconnect. */
    } finally {
      if (epoch === this.epoch && this.writing === copy) {
        this.writing = null;
        if (this.copy !== copy) this.schedule();
      }
    }
  }

  disconnect() {
    this.epoch++;
    this.client = null;
    this.writing = null;
    clearTimeout(this.timer);
  }

  discard() {
    this.disconnect();
    this.storage.removeItem(draftPrefix + this.key);
  }
}
