import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type {
  DraftSetParams,
  DraftTarget,
  PromptDraft,
} from "../../../shared/protocol/generated";

const pathHash = (path: string) =>
  createHash("sha256").update(path).digest("hex");
const retention = 30 * 24 * 60 * 60 * 1000;

export function createDraftStore(db: Database, now = Date.now) {
  const key = (owner: string, connection: string, target: DraftTarget) =>
    [
      owner,
      connection,
      target.terminal_id,
      target.terminal_created_ms,
      target.kind,
    ] as const;
  const get = db.query<
    {
      text: string | null;
      images: string | null;
      revision: number;
      updated_at: number;
    },
    [string, string, string, number, string, number]
  >(`SELECT text, images, revision, updated_at FROM draft_versions
     LEFT JOIN prompt_drafts USING(id)
     WHERE owner=? AND connection=? AND terminal=? AND created_ms=? AND kind=? AND updated_at>=?`);
  return {
    // Proof of upload is recorded only by the HTTP handler. A draft.set
    // supplied path cannot grant filesystem access.
    uploaded(
      owner: string,
      connection: string,
      path: string,
      bytes: Uint8Array,
    ) {
      db.query(
        "INSERT OR REPLACE INTO draft_uploads(owner,connection,path_hash,digest,updated_at) VALUES(?,?,?,?,?)",
      ).run(
        owner,
        connection,
        pathHash(path),
        createHash("sha256").update(bytes).digest("hex"),
        now(),
      );
    },
    uploadDigest(owner: string, connection: string, path: string) {
      return db
        .query<{ digest: string }, [string, string, string, number]>(
          "SELECT digest FROM draft_uploads WHERE owner=? AND connection=? AND path_hash=? AND updated_at>=?",
        )
        .get(owner, connection, pathHash(path), now() - retention)?.digest;
    },
    read(owner: string, connection: string, target: DraftTarget): PromptDraft {
      const row = get.get(...key(owner, connection, target), now() - retention);
      return {
        ...target,
        text: row?.text ?? "",
        images: row?.images ? JSON.parse(row.images) : [],
        revision: row?.revision ?? 0,
        updated_at: row?.updated_at ?? 0,
      };
    },
    write: db.transaction(
      (
        owner: string,
        connection: string,
        target: DraftTarget,
        value: Pick<DraftSetParams, "text" | "images">,
      ): PromptDraft => {
        const { text, images } = value;
        if (typeof text !== "string" || Buffer.byteLength(text) > 256 * 1024)
          throw new Error("Invalid draft text");
        const refs = new Set<number>();
        if (
          !Array.isArray(images) ||
          images.some((image) => {
            if (
              !Number.isSafeInteger(image?.ref) ||
              image.ref < 1 ||
              refs.has(image.ref) ||
              typeof image.path !== "string" ||
              !image.path ||
              /[\x00-\x1f]/.test(image.path)
            )
              return true;
            refs.add(image.ref);
            return false;
          })
        )
          throw new Error("Invalid draft images");
        const saved = text
          ? images.map(({ ref, path }) => ({ ref, path }))
          : [];
        const updated_at = now();
        for (const image of saved)
          db.query(
            "UPDATE draft_uploads SET updated_at=? WHERE owner=? AND connection=? AND path_hash=?",
          ).run(updated_at, owner, connection, pathHash(image.path));
        // Retain only a version after deletion, so a sleeping tab can distinguish
        // a newer clear from a draft that was never uploaded.
        const { id, revision } = db
          .query<
            { id: number; revision: number },
            [string, string, string, number, string, number]
          >(
            `INSERT INTO draft_versions(owner,connection,terminal,created_ms,kind,revision,updated_at)
         VALUES(?,?,?,?,?,1,?) ON CONFLICT(owner,connection,terminal,created_ms,kind)
         DO UPDATE SET revision=revision+1, updated_at=excluded.updated_at RETURNING id,revision`,
          )
          .get(...key(owner, connection, target), updated_at)!;
        if (text)
          db.query(
            "INSERT OR REPLACE INTO prompt_drafts(id,text,images) VALUES(?,?,?)",
          ).run(id, text, JSON.stringify(saved));
        else db.query("DELETE FROM prompt_drafts WHERE id=?").run(id);
        return { ...target, text, images: saved, revision, updated_at };
      },
    ),
    closeTerminal(connection: string, terminal: string, created: number) {
      db.query(
        "DELETE FROM draft_versions WHERE connection=? AND terminal=? AND created_ms=?",
      ).run(connection, terminal, created);
    },
    prune() {
      db.query("DELETE FROM draft_uploads WHERE updated_at<?").run(
        now() - retention,
      );
      db.query("DELETE FROM draft_versions WHERE updated_at<?").run(
        now() - retention,
      );
    },
  };
}
