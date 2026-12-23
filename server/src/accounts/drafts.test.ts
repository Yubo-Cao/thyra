import { expect, test } from "bun:test";
import { openAccountDatabase } from "./database";
import { createAccountStore } from "./store";

const target = {
  pane_id: "p",
  terminal_id: "t",
  terminal_created_ms: 234,
  kind: "terminal",
} as const;
const value = { text: "hello", images: [{ ref: 1, path: "/tmp/test" }] };

test("drafts survive a new store, isolate users and terminal instances, and delete content on clear", () => {
  const db = openAccountDatabase(":memory:");
  const { drafts } = createAccountStore(db);
  const first = drafts.write("local", "c", target, value);
  expect(
    createAccountStore(db).drafts.read("local", "c", {
      ...target,
      pane_id: "moved",
    }),
  ).toEqual({ ...first, pane_id: "moved" });
  expect(drafts.read("user:u", "c", target).text).toBe("");
  expect(drafts.read("local", "other", target).text).toBe("");
  expect(
    drafts.read("local", "c", { ...target, terminal_created_ms: 235 }).text,
  ).toBe("");
  expect(drafts.read("local", "c", { ...target, kind: "agent" }).text).toBe("");
  const cleared = drafts.write("local", "c", target, {
    text: "",
    images: value.images,
  });
  expect(cleared.revision).toBeGreaterThan(first.revision);
  expect(drafts.read("local", "c", target)).toEqual({ ...cleared, images: [] });
  expect(db.query("select * from prompt_drafts").all()).toHaveLength(0);
  db.close();
});
test("draft limits, expiration and terminal cleanup cover both kinds and all users", () => {
  let time = 1;
  const db = openAccountDatabase(":memory:");
  const store = createAccountStore(db, { now: () => time });
  const { drafts } = store;
  const text = "é".repeat(128 * 1024);
  drafts.write("local", "c", target, { text, images: [] });
  expect(() =>
    drafts.write("local", "c", target, { text: text + "!", images: [] }),
  ).toThrow();
  expect(() =>
    drafts.write("local", "c", target, {
      ...value,
      images: [{ ref: 0, path: "oops" }],
    }),
  ).toThrow();
  time += 30 * 86400000;
  store.pruneExpired();
  expect(drafts.read("local", "c", target).text.length).toBe(text.length);
  time++;
  store.pruneExpired();
  expect(db.query("select * from prompt_drafts").all()).toHaveLength(0);
  drafts.write("local", "c", target, value);
  drafts.write("user:x", "c", { ...target, kind: "agent" }, value);
  drafts.closeTerminal("c", "t", 234);
  expect(db.query("select * from prompt_drafts").all()).toHaveLength(0);
  db.close();
});
