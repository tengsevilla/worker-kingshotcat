import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FeedCode } from "../src/feed.js";
import { pollFeed, toMysqlDatetime } from "../src/poller.js";
import { createTestDb, insertCode, truncateAll } from "./helpers/testdb.js";

let db: Pool;

beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db.end();
});
beforeEach(async () => {
  await truncateAll(db);
});

function feedCode(code: string, over: Partial<FeedCode> = {}): FeedCode {
  return { id: 93, code, expiresAt: null, createdAt: "2026-06-04T08:26:33.194Z", ...over };
}

async function row(code: string) {
  const [rows] = await db.query<RowDataPacket[]>("SELECT * FROM gift_codes WHERE code = ?", [code]);
  return rows[0];
}

describe("toMysqlDatetime", () => {
  it("drops the milliseconds the feed sends and keeps UTC", () => {
    expect(toMysqlDatetime("2026-06-04T08:26:33.194Z")).toBe("2026-06-04 08:26:33");
  });
});

describe("pollFeed — insert", () => {
  it("inserts an unknown code as active with its feed fields", async () => {
    const summary = await pollFeed(db, [
      feedCode("NEWCODE", { id: 99, expiresAt: "2026-09-01T00:00:00.000Z" }),
    ]);

    expect(summary).toEqual({ seen: 1, inserted: 1, resurrected: 0 });
    const r = await row("NEWCODE");
    expect(r?.state).toBe("active");
    expect(r?.dead_reason).toBeNull();
    expect(r?.source_id).toBe(99);
    expect(r?.source_created_at).toBe("2026-06-04 08:26:33");
    expect(r?.expires_at).toBe("2026-09-01 00:00:00");
    expect(r?.last_seen_at).not.toBeNull();
  });

  it("keeps a null expiresAt null — null means never expires, not unknown", async () => {
    await pollFeed(db, [feedCode("FOREVER", { expiresAt: null })]);
    expect((await row("FOREVER"))?.expires_at).toBeNull();
  });

  it("is idempotent — a second poll updates rather than duplicating", async () => {
    await pollFeed(db, [feedCode("SAMECODE")]);
    const second = await pollFeed(db, [feedCode("SAMECODE")]);

    expect(second.inserted).toBe(0);
    const [rows] = await db.query<RowDataPacket[]>("SELECT COUNT(*) n FROM gift_codes");
    expect(rows[0]?.n).toBe(1);
  });

  it("treats codes differing only in case as distinct (ascii_bin)", async () => {
    await pollFeed(db, [feedCode("Kingshot888"), feedCode("KINGSHOT888", { id: 94 })]);
    const [rows] = await db.query<RowDataPacket[]>("SELECT COUNT(*) n FROM gift_codes");
    expect(rows[0]?.n).toBe(2);
  });
});

describe("pollFeed — last_seen_at", () => {
  it("bumps last_seen_at for a code the feed still lists", async () => {
    await insertCode(db, "SEEN");
    await db.query("UPDATE gift_codes SET last_seen_at = '2020-01-01 00:00:00' WHERE code = 'SEEN'");

    await pollFeed(db, [feedCode("SEEN")]);
    expect((await row("SEEN"))?.last_seen_at).not.toBe("2020-01-01 00:00:00");
  });

  it("leaves codes the feed omits completely alone", async () => {
    await insertCode(db, "OMITTED");
    await pollFeed(db, [feedCode("LISTED")]);

    const r = await row("OMITTED");
    expect(r?.state).toBe("active");
    expect(r?.last_seen_at).toBeNull();
  });
});

describe("pollFeed — the resurrection rule", () => {
  it("resurrects a dead('manual') code the feed lists again", async () => {
    await insertCode(db, "Kingshot888", "dead", "manual");

    const summary = await pollFeed(db, [feedCode("Kingshot888")]);

    expect(summary.resurrected).toBe(1);
    const r = await row("Kingshot888");
    expect(r?.state).toBe("active");
    expect(r?.dead_reason).toBeNull();
    expect(r?.dead_at).toBeNull();
  });

  it("does NOT resurrect a code killed by err_code 40007 (dead_reason='expired')", async () => {
    await insertCode(db, "EXPIRED1", "dead", "expired");

    const summary = await pollFeed(db, [feedCode("EXPIRED1")]);

    expect(summary.resurrected).toBe(0);
    const r = await row("EXPIRED1");
    expect(r?.state).toBe("dead");
    expect(r?.dead_reason).toBe("expired");
    expect(r?.dead_at).not.toBeNull();
  });

  it("does NOT resurrect any code killed by a real API verdict", async () => {
    for (const reason of ["expired", "not_found", "claim_limit", "code_error"]) {
      await insertCode(db, `DEAD_${reason}`, "dead", reason);
    }

    const summary = await pollFeed(
      db,
      ["expired", "not_found", "claim_limit", "code_error"].map((r) => feedCode(`DEAD_${r}`)),
    );

    expect(summary.resurrected).toBe(0);
    for (const reason of ["expired", "not_found", "claim_limit", "code_error"]) {
      const r = await row(`DEAD_${reason}`);
      expect(r?.state, reason).toBe("dead");
      expect(r?.dead_reason, reason).toBe(reason);
    }
  });

  it("still refreshes feed fields on a code it refuses to resurrect", async () => {
    await insertCode(db, "EXPIRED2", "dead", "expired");
    await pollFeed(db, [feedCode("EXPIRED2", { id: 77 })]);

    const r = await row("EXPIRED2");
    expect(r?.source_id).toBe(77);
    expect(r?.last_seen_at).not.toBeNull();
    expect(r?.state).toBe("dead");
  });

  it("counts a mixed batch correctly", async () => {
    await insertCode(db, "MANUAL1", "dead", "manual");
    await insertCode(db, "EXPIRED3", "dead", "expired");
    await insertCode(db, "ALIVE", "active");

    const summary = await pollFeed(db, [
      feedCode("MANUAL1"),
      feedCode("EXPIRED3"),
      feedCode("ALIVE"),
      feedCode("BRANDNEW"),
    ]);

    expect(summary).toEqual({ seen: 4, inserted: 1, resurrected: 1 });
  });
});
