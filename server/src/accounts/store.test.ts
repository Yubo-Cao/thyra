import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, openAccountDatabase } from "./database";
import {
  createAccountStore,
  hashSecret,
  IdentityLinkedElsewhereError,
  randomToken,
  suggestUserName,
} from "./store";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function memoryStore(now = () => 1_000_000) {
  return createAccountStore(openAccountDatabase(":memory:"), { now });
}

describe("account database", () => {
  test("is private, migrated once, and refuses a newer schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "thyra-db-"));
    dirs.push(dir);
    const path = join(dir, "thyra", "thyra.db");
    const db = openAccountDatabase(path);
    if (process.platform !== "win32")
      expect(statSync(path).mode & 0o777).toBe(0o600);
    migrate(db);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 10 });
    db.run("PRAGMA user_version = 99");
    expect(() => migrate(db)).toThrow("newer than this Thyra");
    db.close();
  });

  test("migrates version five accounts without changing their data", () => {
    const db = openAccountDatabase(":memory:");
    try {
      const store = createAccountStore(db);
      const user = store.createUser({ name: "board-owner", role: "member" });
      const before = db.query("SELECT * FROM users WHERE id=?").get(user.id);
      db.run("DROP TABLE board_messages");
      db.run("DROP TABLE board_credentials");
      db.run("PRAGMA user_version = 5");
      migrate(db);
      expect(db.query("PRAGMA user_version").get()).toEqual({
        user_version: 10,
      });
      expect(db.query("SELECT * FROM users WHERE id=?").get(user.id)).toEqual(
        before,
      );
      expect(
        db.query("SELECT COUNT(*) AS n FROM board_messages").get(),
      ).toEqual({ n: 0 });
      expect(
        db.query("SELECT COUNT(*) AS n FROM board_credentials").get(),
      ).toEqual({ n: 0 });
      migrate(db);
      expect(db.query("SELECT * FROM users WHERE id=?").get(user.id)).toEqual(
        before,
      );
    } finally {
      db.close();
    }
  });

  test("migrates over objects an aborted migration left behind", () => {
    const db = openAccountDatabase(":memory:");
    const version = () =>
      (db.query("PRAGMA user_version").get() as { user_version: number })
        .user_version;
    const names = (type: string) =>
      db
        .query<{ name: string }, [string]>(
          "SELECT name FROM sqlite_master WHERE type = ?",
        )
        .all(type)
        .map((row) => row.name);
    const columns = (table: string) =>
      db
        .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => row.name);
    const latest = version();
    // Undo the fourth migration (and the fifth, which builds on it) except
    // for the index and a column it added, as an unreleased build left them
    // in a live database.
    for (const table of ["email_codes", "oauth_flows", "invites", "settings"])
      db.run(`DROP TABLE ${table}`);
    db.run("ALTER TABLE identities DROP COLUMN avatar_url");
    db.run("ALTER TABLE users DROP COLUMN avatar");
    db.run("PRAGMA user_version = 3");
    expect(names("index")).toContain("identities_email");
    expect(columns("identities")).toContain("email_verified");

    migrate(db);
    expect(version()).toBe(latest);
    expect(names("table")).toEqual(
      expect.arrayContaining(["email_codes", "oauth_flows", "invites"]),
    );
    expect(columns("identities")).toEqual(
      expect.arrayContaining(["email_verified", "avatar_url"]),
    );
    expect(columns("users")).toContain("avatar");
    expect(columns("invites")).toContain("id");

    // An object that cannot be reused still fails, naming the migration.
    db.run("DROP INDEX identities_email");
    db.run("CREATE TABLE identities_email (x)");
    db.run("PRAGMA user_version = 3");
    expect(() => migrate(db)).toThrow(
      `account database migration 4 of ${latest} failed`,
    );
    expect(version()).toBe(3);
    db.close();
  });

  test("gives invitations made before ids an id", () => {
    const db = openAccountDatabase(":memory:");
    const store = createAccountStore(db);
    const user = store.createUser({ name: "pat", role: "member" });
    db.run("DROP INDEX invites_id");
    db.run("DROP TABLE settings");
    db.run("ALTER TABLE invites DROP COLUMN id");
    db.query(
      "INSERT INTO invites (token_hash, user_id, email, created_at, expires_at) VALUES ('h', $user, 'pat@example.com', 1, 2)",
    ).run({ user: user.id });
    db.run("PRAGMA user_version = 4");
    migrate(db);
    expect(
      db.query<{ id: string }, []>("SELECT id FROM invites").get()?.id,
    ).toMatch(/^i_[0-9a-f]{18}$/);
    db.close();
  });

  test("stores session and enrollment secrets only as digests", () => {
    const dir = mkdtempSync(join(tmpdir(), "thyra-db-"));
    dirs.push(dir);
    const path = join(dir, "thyra.db");
    const store = createAccountStore(openAccountDatabase(path));
    const user = store.createUser({ name: "alice", role: "member" });
    const { token } = store.createSession({
      userId: user.id,
      authMethod: "passkey",
    });
    const { secret } = store.createEnrollment(user.id, "cli");
    store.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const bytes = readFileSync(path).toString("latin1");
    expect(bytes).not.toContain(token);
    expect(bytes).not.toContain(secret);
    expect(bytes).toContain(hashSecret(token));
    store.db.close();
  });
});

describe("account store", () => {
  test("names are validated, unique, and suggested from logins", () => {
    const store = memoryStore();
    store.createUser({ name: "Alice", role: "admin" });
    expect(() => store.createUser({ name: "alice", role: "member" })).toThrow(
      "already exists",
    );
    expect(() =>
      store.createUser({ name: "no spaces", role: "member" }),
    ).toThrow();
    expect(suggestUserName("Yubo.Cao@example.com")).toBe("yubo.cao");
    expect(store.uniqueName("alice@github")).toBe("alice-2");
  });

  test("sessions resolve, expire, rotate on privilege change and revoke", () => {
    let now = 1_000_000;
    const store = memoryStore(() => now);
    const user = store.createUser({ name: "bob", role: "member" });
    const { token, session } = store.createSession({
      userId: user.id,
      authMethod: "passkey",
      ttlMs: 60_000,
    });
    expect(store.resolveSession(token)?.user.id).toBe(user.id);
    expect(store.resolveSession("guess")).toBeNull();

    // A grant bumps the privilege epoch; the old session is rotated.
    expect(
      store.setGrant({
        connectionId: "c1",
        workspaceId: "w1",
        userId: user.id,
        role: "viewer",
        actor: "cli",
      }),
    ).toBe(true);
    const bumped = store.getUser(user.id)!;
    expect(bumped.privilegeEpoch).toBe(session.privilegeEpoch + 1);
    const rotated = store.rotateSession(session.idHash)!;
    expect(rotated.token).not.toBe(token);
    expect(rotated.session.publicId).toBe(session.publicId);
    expect(rotated.session.privilegeEpoch).toBe(bumped.privilegeEpoch);
    // The old cookie survives briefly for racing requests, at the new epoch.
    expect(store.resolveSession(token)?.session.privilegeEpoch).toBe(
      bumped.privilegeEpoch,
    );
    expect(store.listSessions(user.id).map((entry) => entry.publicId)).toEqual([
      session.publicId,
    ]);
    now += 61_000;
    expect(store.resolveSession(token)).toBeNull();
    expect(store.resolveSession(rotated.token)).toBeNull();

    const next = store.createSession({
      userId: user.id,
      authMethod: "tailscale",
    });
    expect(
      store.revokeSession(next.session.publicId, {
        userId: "someone-else",
        actor: null,
      }),
    ).toBeNull();
    expect(
      store.revokeSession(next.session.publicId, {
        userId: user.id,
        actor: user.id,
      }),
    ).not.toBeNull();
    expect(store.resolveSession(next.token)).toBeNull();
  });

  test("disabled users lose sessions; deleting cascades", () => {
    const store = memoryStore();
    const user = store.createUser({ name: "carol", role: "member" });
    const { token } = store.createSession({
      userId: user.id,
      authMethod: "passkey",
    });
    store.setDisabled(user.id, true, "cli");
    expect(store.resolveSession(token)).toBeNull();
    store.setDisabled(user.id, false, "cli");
    store.linkIdentity({
      provider: "tailscale",
      subject: "carol@gh",
      userId: user.id,
    });
    store.setGrant({
      connectionId: "c1",
      workspaceId: "w1",
      userId: user.id,
      role: "editor",
      actor: null,
    });
    expect(store.findUser("carol@gh")?.id).toBe(user.id);
    expect(store.deleteUser(user.id, "cli")).toBe(true);
    expect(store.findIdentity("tailscale", "carol@gh")).toBeNull();
    expect(store.grantsOn("c1", "w1")).toEqual([]);
  });

  test("an identity stays with its account unless a link says to move it", () => {
    const store = memoryStore();
    const a = store.createUser({ name: "a", role: "member" });
    const b = store.createUser({ name: "b", role: "member" });
    const identity = { provider: "github", subject: "101" };
    store.linkIdentity({ ...identity, userId: a.id, email: "a@example.com" });
    // The owner refreshes its own identity.
    store.linkIdentity({ ...identity, userId: a.id, displayName: "@a" });
    expect(store.identitiesOf(a.id)[0]).toMatchObject({
      email: "a@example.com",
      displayName: "@a",
    });
    expect(() => store.linkIdentity({ ...identity, userId: b.id })).toThrow(
      IdentityLinkedElsewhereError,
    );
    expect(store.findIdentity("github", "101")?.id).toBe(a.id);
    expect(store.identitiesOf(b.id)).toEqual([]);
    store.linkIdentity({ ...identity, userId: b.id, move: true });
    expect(store.findIdentity("github", "101")?.id).toBe(b.id);
  });

  test("grants change roles, report no-ops, and go when a workspace closes", () => {
    const store = memoryStore();
    const a = store.createUser({ name: "a", role: "member" });
    const b = store.createUser({ name: "b", role: "member" });
    const grant = (
      userId: string,
      role: "owner" | "editor" | "viewer" | null,
    ) =>
      store.setGrant({
        connectionId: "c1",
        workspaceId: "w1",
        userId,
        role,
        actor: null,
      });
    expect(grant(a.id, "editor")).toBe(true);
    expect(grant(a.id, "editor")).toBe(false);
    expect(grant(a.id, "owner")).toBe(true);
    expect(grant(b.id, "viewer")).toBe(true);
    expect(store.grantsOf(a.id).get("c1\u0000w1")).toBe("owner");
    expect(
      store.grantsOn("c1", "w1").map((entry) => [entry.userName, entry.role]),
    ).toEqual([
      ["a", "owner"],
      ["b", "viewer"],
    ]);
    const before = store.changeStamp();
    expect(store.removeWorkspaceGrants("c1", "w1").sort()).toEqual(
      [a.id, b.id].sort(),
    );
    expect(store.changeStamp()).not.toBe(before);
    expect(grant(b.id, null)).toBe(false);
    expect(store.listAudit(3).map((entry) => entry.action)).toContain(
      "grant.workspace_closed",
    );
  });

  test("enrollment secrets are single-use and expire", () => {
    let now = 5_000;
    const store = memoryStore(() => now);
    const user = store.createUser({ name: "dave", role: "member" });
    const { secret } = store.createEnrollment(user.id, "cli", 1000);
    expect(store.enrollmentUser(secret)?.id).toBe(user.id);
    expect(store.consumeEnrollment(secret)).toBe(true);
    expect(store.consumeEnrollment(secret)).toBe(false);
    const late = store.createEnrollment(user.id, "cli", 1000);
    now += 2000;
    expect(store.enrollmentUser(late.secret)).toBeNull();
  });
});

test("random tokens never start with a dash, so the CLI takes them as ids", () => {
  for (let i = 0; i < 2000; i++) expect(randomToken(9)).not.toStartWith("-");
});
