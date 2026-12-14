import { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";

export const digest = (text: string) =>
  createHash("sha256").update(text).digest("base64url");
export type Limit = { burst: number; perMinute: number; daily: number };
type Bucket = { tokens: number; updated: number; used: number };
type Subscription = {
  id: string;
  device: string;
  sender: string;
  token: string | null;
};

export function openStore(path: string) {
  const db = new Database(path, { create: true });
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=3000;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY, secret TEXT NOT NULL, token TEXT UNIQUE
    );
    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES devices(id), sender TEXT NOT NULL,
      pushes INTEGER NOT NULL DEFAULT 0, last INTEGER
    );
    CREATE INDEX IF NOT EXISTS by_device ON subscriptions(device);
    CREATE TABLE IF NOT EXISTS retired (hash TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS buckets (
      id TEXT PRIMARY KEY, tokens REAL NOT NULL, updated INTEGER NOT NULL, used INTEGER NOT NULL
    );
  `);
  const find = db.query<Subscription, [string]>(
    "SELECT s.*, d.token FROM subscriptions s JOIN devices d ON d.id=s.device WHERE s.id=?",
  );
  const list = db.query<
    { id: string; pushes: number; last: number | null },
    [string]
  >("SELECT id,pushes,last FROM subscriptions WHERE device=?");
  const bucket = db.query<Bucket, [string]>("SELECT * FROM buckets WHERE id=?");
  const write = db.prepare("INSERT OR REPLACE INTO buckets VALUES(?,?,?,?)");
  const tombstone = db.query("SELECT 1 FROM retired WHERE hash=?");
  function retire(id: string) {
    // Retain only a non-routing digest, so stale clients receive 410 and
    // a device cannot reissue a revoked endpoint.
    db.run("INSERT INTO retired VALUES(?)", [digest(id)]);
    db.run("DELETE FROM subscriptions WHERE id=?", [id]);
    db.run("DELETE FROM buckets WHERE id=?", ["sub:" + id]);
  }
  function charge(id: string, limit: Limit, now: number) {
    const old = bucket.get(id);
    const tokens = old
      ? Math.min(
          limit.burst,
          old.tokens +
            (Math.max(0, now - old.updated) * limit.perMinute) / 60000,
        )
      : limit.burst;
    const used =
      old && Math.floor(old.updated / 86400000) === Math.floor(now / 86400000)
        ? old.used
        : 0;
    if (tokens < 1 || used >= limit.daily) return false;
    return () => write.run(id, tokens - 1, now, used + 1);
  }
  return {
    db,
    authenticate(device: string, secret: string) {
      const row = db
        .query<{ secret: string }, [string]>(
          "SELECT secret FROM devices WHERE id=?",
        )
        .get(device);
      if (!row) return "unknown";
      return timingSafeEqual(
        Buffer.from(row.secret),
        Buffer.from(digest("auth:" + secret)),
      )
        ? "valid"
        : "denied";
    },
    register(device: string, secret: string, token: string) {
      const owner = db
        .query<{ id: string }, [string]>("SELECT id FROM devices WHERE token=?")
        .get(token);
      if (owner && owner.id !== device) return false;
      db.run(
        "INSERT INTO devices VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token, secret=excluded.secret",
        [device, digest("auth:" + secret), token],
      );
      return true;
    },
    list: (device: string) => list.all(device),
    lookup: (id: string) => find.get(id),
    retired: (id: string) => !!tombstone.get(digest(id)),
    grant: db.transaction(
      (device: string, id: string, sender: string, replaces?: string) => {
        if (
          tombstone.get(digest(id)) ||
          !db
            .query("SELECT 1 FROM devices WHERE id=? AND token IS NOT NULL")
            .get(device)
        )
          return false;
        const existing = find.get(id);
        if (existing)
          return existing.device === device && existing.sender === sender;
        if (replaces) {
          const old = find.get(replaces);
          if (!old || old.device !== device || old.sender !== sender)
            return false;
          retire(replaces);
        }
        if (list.all(device).length >= 64) return false;
        db.run("INSERT INTO subscriptions(id,device,sender) VALUES(?,?,?)", [
          id,
          device,
          sender,
        ]);
        return true;
      },
    ),
    revoke: db.transaction((device: string, id: string) => {
      if (find.get(id)?.device === device) retire(id);
    }),
    unregistered: db.transaction((device: string, token: string) => {
      // A concurrent token refresh must survive a late response for an old token.
      if (
        db
          .prepare("UPDATE devices SET token=NULL WHERE id=? AND token=?")
          .run(device, token).changes
      )
        for (const { id } of list.all(device)) retire(id);
    }),
    reserve: db.transaction(
      (
        sub: Subscription,
        limits: { subscription: Limit; sender: Limit },
        now: number,
      ) => {
        const a = charge("sub:" + sub.id, limits.subscription, now);
        const b = charge("key:" + digest(sub.sender), limits.sender, now);
        if (!a || !b) return false;
        a();
        b();
        return true;
      },
    ),
    accepted(id: string, now: number) {
      db.run("UPDATE subscriptions SET pushes=pushes+1,last=? WHERE id=?", [
        now,
        id,
      ]);
    },
    stats: () =>
      db
        .query(
          "SELECT (SELECT count(*) FROM devices WHERE token IS NOT NULL) devices, count(*) subscriptions, coalesce(sum(pushes),0) pushes FROM subscriptions",
        )
        .get(),
  };
}
