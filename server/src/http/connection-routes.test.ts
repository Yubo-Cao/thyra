import { expect, test } from "bun:test";
import { openAccountDatabase } from "../accounts/database";
import { createDraftStore } from "../accounts/drafts";
import { previewDraftImage } from "./connection-routes";

test("draft previews require pane input and the original user's unchanged upload", async () => {
  let time = 1;
  const db = openAccountDatabase(":memory:");
  const drafts = createDraftStore(db, () => time);
  const path = "/tmp/herdr-img-123-" + "a".repeat(32) + ".png";
  const pane = { workspace_id: "w", pane_id: "p" };
  const query = new URLSearchParams({ ...pane, path });
  let body = "fixture";
  const connection = {
    herdr: { call: async () => ({ pane }) },
    files: { downloadWorkspaceFile: async () => new Response(body) },
  } as unknown as Parameters<typeof previewDraftImage>[0];
  const preview = (user = "user:a", write = true, claim = true) =>
    previewDraftImage(
      connection,
      "c",
      query,
      drafts,
      { admin: false, write, canUsePane: () => claim },
      user,
    );
  drafts.write(
    "user:a",
    "c",
    { ...pane, terminal_id: "t", terminal_created_ms: 123, kind: "terminal" },
    { text: "[Image #1]", images: [{ ref: 1, path }] },
  );
  expect((await preview()).status).toBe(404);
  drafts.uploaded("user:a", "c", path, new TextEncoder().encode(body));
  expect(await (await preview()).text()).toBe(body);
  expect((await preview("user:b")).status).toBe(404);
  expect((await preview("user:a", false)).status).toBe(404);
  expect((await preview("user:a", true, false)).status).toBe(404);
  body = "replacement";
  expect((await preview()).status).toBe(404);
  time += 31 * 86400000;
  drafts.prune();
  expect(drafts.uploadDigest("user:a", "c", path)).toBeUndefined();
  db.close();
});
