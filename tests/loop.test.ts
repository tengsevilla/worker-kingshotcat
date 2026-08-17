import type { Pool, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_ATTEMPTS, runRedemptions, selectWork, type LoopOptions, type SendFn } from "../src/loop.js";
import type { RedeemRequest, RedeemResult } from "../src/redeem.js";
import { createTestDb, insertCode, insertPlayer, truncateAll } from "./helpers/testdb.js";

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

/** The HTTP layer, stubbed. Records what was sent, replies from a script. */
function stubSend(reply: (req: RedeemRequest, n: number) => Partial<RedeemResult>): SendFn & {
  sent: RedeemRequest[];
} {
  const sent: RedeemRequest[] = [];
  const fn = async (req: RedeemRequest): Promise<RedeemResult> => {
    sent.push(req);
    return { errCode: 20000, msg: "", rateLimitRemaining: 29, ...reply(req, sent.length) };
  };
  return Object.assign(fn, { sent });
}

/** Never actually wait — parking is 60s and the tests assert on it. */
const opts = (over: Partial<LoopOptions> = {}): LoopOptions => ({
  maxRequests: 100,
  delayMs: 0,
  onlyFid: null,
  sleep: async () => {},
  ...over,
});

async function redemption(playerId: number, codeId: number) {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT * FROM redemptions WHERE player_id = ? AND code_id = ?",
    [playerId, codeId],
  );
  return rows[0];
}

async function scalar(sql: string, params: unknown[] = []) {
  const [rows] = await db.query<RowDataPacket[]>(sql, params);
  return rows[0];
}

describe("selectWork", () => {
  it("returns one unit per active-player x active-code pair", async () => {
    await insertPlayer(db, 1001);
    await insertPlayer(db, 1002);
    await insertCode(db, "CODE_A");
    await insertCode(db, "CODE_B");

    expect(await selectWork(db)).toHaveLength(4);
  });

  it("excludes dead codes, inactive players, and terminal rows", async () => {
    const active = await insertPlayer(db, 1001);
    await insertPlayer(db, 1002);
    await db.query("UPDATE players SET state = 'not_found' WHERE fid = 1002");
    const code = await insertCode(db, "CODE_A");
    await insertCode(db, "CODE_DEAD", "dead", "expired");

    // Terminal row for the one remaining live pair.
    await db.query("INSERT INTO redemptions (player_id, code_id, status) VALUES (?, ?, 'success')", [active, code]);

    expect(await selectWork(db)).toHaveLength(0);
  });

  it("re-offers a pending row until attempts hits MAX_ATTEMPTS", async () => {
    const p = await insertPlayer(db, 1001);
    const c = await insertCode(db, "CODE_A");
    await db.query("INSERT INTO redemptions (player_id, code_id, status, attempts) VALUES (?, ?, 'pending', ?)", [
      p,
      c,
      MAX_ATTEMPTS - 1,
    ]);
    expect(await selectWork(db)).toHaveLength(1);

    await db.query("UPDATE redemptions SET attempts = ?", [MAX_ATTEMPTS]);
    expect(await selectWork(db)).toHaveLength(0);
  });
});

describe("runRedemptions — success", () => {
  it("writes a success row per pair and increments attempts", async () => {
    const p = await insertPlayer(db, 1001);
    const c = await insertCode(db, "CODE_A");

    const send = stubSend(() => ({ errCode: 20000 }));
    const s = await runRedemptions(db, send, opts());

    expect(s.attempted).toBe(1);
    expect(s.byOutcome.success).toBe(1);
    expect(send.sent[0]).toEqual({ fid: "1001", kid: 111, cdk: "CODE_A" });

    const r = await redemption(p, c);
    expect(r?.status).toBe("success");
    expect(r?.err_code).toBe(20000);
    expect(r?.attempts).toBe(1);
    expect(r?.last_attempt_at).not.toBeNull();
  });

  it("records 40008 as 'already' — a replay is a success, not a failure", async () => {
    const p = await insertPlayer(db, 1001);
    const c = await insertCode(db, "CODE_A");

    await runRedemptions(db, stubSend(() => ({ errCode: 40008, msg: "RECEIVED." })), opts());

    const r = await redemption(p, c);
    expect(r?.status).toBe("already");
    expect(r?.msg).toBe("RECEIVED.");
  });
});

describe("runRedemptions — code_dead", () => {
  it("kills the code and stops trying it for the rest of the roster", async () => {
    for (const fid of [1001, 1002, 1003]) await insertPlayer(db, fid);
    const c = await insertCode(db, "EXPIRED");

    const send = stubSend(() => ({ errCode: 40007, msg: "Expired" }));
    const s = await runRedemptions(db, send, opts());

    // One request total, not three.
    expect(send.sent).toHaveLength(1);
    expect(s.attempted).toBe(1);
    expect(s.skipped.deadCode).toBe(2);

    const code = await scalar("SELECT state, dead_reason, dead_at FROM gift_codes WHERE id = ?", [c]);
    expect(code?.state).toBe("dead");
    expect(code?.dead_reason).toBe("expired");
    expect(code?.dead_at).not.toBeNull();
  });

  it("maps each code-killing err_code to its dead_reason", async () => {
    const expected = { 40007: "expired", 40014: "not_found", 40005: "claim_limit", 40015: "code_error" };
    await insertPlayer(db, 1001);

    for (const [errCode, reason] of Object.entries(expected)) {
      const c = await insertCode(db, `C_${errCode}`);
      await runRedemptions(db, stubSend(() => ({ errCode: Number(errCode) })), opts({ maxRequests: 1 }));
      const code = await scalar("SELECT dead_reason FROM gift_codes WHERE id = ?", [c]);
      expect(code?.dead_reason, errCode).toBe(reason);
      await db.query("UPDATE gift_codes SET state = 'dead' WHERE id = ?", [c]);
    }
  });

  it("leaves other codes alive", async () => {
    await insertPlayer(db, 1001);
    const bad = await insertCode(db, "AAA_BAD");
    const good = await insertCode(db, "ZZZ_GOOD");

    await runRedemptions(
      db,
      stubSend((req) => ({ errCode: req.cdk === "AAA_BAD" ? 40007 : 20000 })),
      opts(),
    );

    expect((await scalar("SELECT state FROM gift_codes WHERE id = ?", [bad]))?.state).toBe("dead");
    expect((await scalar("SELECT state FROM gift_codes WHERE id = ?", [good]))?.state).toBe("active");
  });
});

describe("runRedemptions — player_dead", () => {
  it("flags the player and skips their remaining codes", async () => {
    const p = await insertPlayer(db, 1001);
    await insertCode(db, "CODE_A");
    await insertCode(db, "CODE_B");

    const send = stubSend(() => ({ errCode: 40020, msg: "wrong kingdom" }));
    const s = await runRedemptions(db, send, opts());

    expect(send.sent).toHaveLength(1);
    expect(s.skipped.deadPlayer).toBe(1);

    const player = await scalar("SELECT state, state_reason FROM players WHERE id = ?", [p]);
    expect(player?.state).toBe("wrong_kingdom");
    expect(player?.state_reason).toContain("40020");
  });

  it("maps each player-killing err_code to its player state", async () => {
    const expected = { 40001: "not_found", 40020: "wrong_kingdom", 40009: "disabled" };
    await insertCode(db, "CODE_A");

    for (const [errCode, state] of Object.entries(expected)) {
      const p = await insertPlayer(db, 2000 + Number(errCode.slice(-2)));
      await runRedemptions(
        db,
        stubSend(() => ({ errCode: Number(errCode) })),
        opts({ maxRequests: 1, onlyFid: String(2000 + Number(errCode.slice(-2))) }),
      );
      expect((await scalar("SELECT state FROM players WHERE id = ?", [p]))?.state, errCode).toBe(state);
    }
  });

  it("records the pair as failed, not ineligible", async () => {
    const p = await insertPlayer(db, 1001);
    const c = await insertCode(db, "CODE_A");
    await runRedemptions(db, stubSend(() => ({ errCode: 40001 })), opts());
    expect((await redemption(p, c))?.status).toBe("failed");
  });
});

describe("runRedemptions — ineligible", () => {
  it("is terminal for the pair only — other players still get tried", async () => {
    await insertPlayer(db, 1001);
    await insertPlayer(db, 1002);
    const c = await insertCode(db, "CODE_A");

    const send = stubSend((req) => ({ errCode: req.fid === "1001" ? 40006 : 20000 }));
    await runRedemptions(db, send, opts());

    expect(send.sent).toHaveLength(2);
    expect((await scalar("SELECT status FROM redemptions WHERE player_id = 1 AND code_id = ?", [c]))?.status).toBe(
      "ineligible",
    );
    expect((await scalar("SELECT state FROM gift_codes WHERE id = ?", [c]))?.state).toBe("active");
    expect((await scalar("SELECT state FROM players WHERE fid = 1001"))?.state).toBe("active");
  });
});

describe("runRedemptions — transient", () => {
  it("leaves the row pending and parks the fid, but keeps going for others", async () => {
    const p1 = await insertPlayer(db, 1001);
    await insertPlayer(db, 1002);
    await insertCode(db, "CODE_A");
    await insertCode(db, "CODE_B");

    const send = stubSend((req) => ({ errCode: req.fid === "1001" ? 40019 : 20000 }));
    const s = await runRedemptions(db, send, opts());

    // fid 1001 is tried once then parked for 60s; fid 1002 gets both codes.
    expect(s.skipped.parkedFid).toBe(1);
    expect(send.sent.filter((r) => r.fid === "1001")).toHaveLength(1);
    expect(send.sent.filter((r) => r.fid === "1002")).toHaveLength(2);

    const r = await redemption(p1, 1);
    expect(r?.status).toBe("pending");
    expect(r?.attempts).toBe(1);
  });

  it("retires a pair to 'failed' once attempts reaches MAX_ATTEMPTS", async () => {
    const p = await insertPlayer(db, 1001);
    const c = await insertCode(db, "CODE_A");
    await db.query("INSERT INTO redemptions (player_id, code_id, status, attempts) VALUES (?, ?, 'pending', ?)", [
      p,
      c,
      MAX_ATTEMPTS - 1,
    ]);

    await runRedemptions(db, stubSend(() => ({ errCode: 40004 })), opts());

    const r = await redemption(p, c);
    expect(r?.attempts).toBe(MAX_ATTEMPTS);
    expect(r?.status).toBe("failed");
    expect(await selectWork(db)).toHaveLength(0);
  });
});

describe("runRedemptions — halt", () => {
  it("err_code 0 stops the run dead and writes NO redemption row", async () => {
    await insertPlayer(db, 1001);
    await insertPlayer(db, 1002);
    await insertPlayer(db, 1003);
    await insertCode(db, "CODE_A");

    const send = stubSend(() => ({ errCode: 0, msg: "Sign Error" }));
    const s = await runRedemptions(db, send, opts());

    expect(send.sent).toHaveLength(1);
    expect(s.halted?.entry.outcome).toBe("halt");
    expect(s.halted?.entry.meaning).toMatch(/salt rotated/i);
    expect((await scalar("SELECT COUNT(*) n FROM redemptions"))?.n).toBe(0);
  });

  it("halts on an unrecognised err_code 0 too", async () => {
    await insertPlayer(db, 1001);
    await insertCode(db, "CODE_A");
    const s = await runRedemptions(db, stubSend(() => ({ errCode: 0, msg: "brand new" })), opts());
    expect(s.halted).not.toBeNull();
  });

  it("halts on captcha codes — the captcha flow coming back is not routine", async () => {
    for (const errCode of [40100, 40102, 40103]) {
      await truncateAll(db);
      await insertPlayer(db, 1001);
      await insertCode(db, "CODE_A");
      const s = await runRedemptions(db, stubSend(() => ({ errCode })), opts());
      expect(s.halted, String(errCode)).not.toBeNull();
    }
  });

  it("does not touch gift_codes or players on halt", async () => {
    await insertPlayer(db, 1001);
    const c = await insertCode(db, "CODE_A");
    await runRedemptions(db, stubSend(() => ({ errCode: 0, msg: "time Expired" })), opts());

    expect((await scalar("SELECT state FROM gift_codes WHERE id = ?", [c]))?.state).toBe("active");
    expect((await scalar("SELECT state FROM players WHERE fid = 1001"))?.state).toBe("active");
  });
});

describe("runRedemptions — safety limits", () => {
  it("never sends more than maxRequests", async () => {
    for (let i = 0; i < 20; i++) await insertPlayer(db, 3000 + i);
    await insertCode(db, "CODE_A");

    const send = stubSend(() => ({ errCode: 20000 }));
    const s = await runRedemptions(db, send, opts({ maxRequests: 3 }));

    expect(send.sent).toHaveLength(3);
    expect(s.capReached).toBe(true);
    expect(s.workUnits).toBe(20);
  });

  it("stops when x-ratelimit-remaining hits the floor", async () => {
    for (let i = 0; i < 10; i++) await insertPlayer(db, 3000 + i);
    await insertCode(db, "CODE_A");

    // Count down 29, 28, ... — the floor is 2.
    const send = stubSend((_req, n) => ({ errCode: 20000, rateLimitRemaining: 5 - n }));
    const s = await runRedemptions(db, send, opts());

    expect(send.sent).toHaveLength(3);
    expect(s.rateLimitStop).toBe(true);
  });

  it("onlyFid restricts the run to that one player", async () => {
    for (const fid of [1001, 1002, 1003]) await insertPlayer(db, fid);
    await insertCode(db, "CODE_A");

    const send = stubSend(() => ({ errCode: 20000 }));
    const s = await runRedemptions(db, send, opts({ onlyFid: "1002" }));

    expect(send.sent).toEqual([{ fid: "1002", kid: 111, cdk: "CODE_A" }]);
    expect(s.workUnits).toBe(1);
  });

  it("sends nothing when there is no work", async () => {
    const send = stubSend(() => ({ errCode: 20000 }));
    const s = await runRedemptions(db, send, opts());
    expect(send.sent).toHaveLength(0);
    expect(s.attempted).toBe(0);
  });
});

describe("runRedemptions — unmapped and worker-bug codes", () => {
  it("40003 is our bug: failed, terminal, run continues", async () => {
    const p = await insertPlayer(db, 1001);
    const c = await insertCode(db, "CODE_A");
    const s = await runRedemptions(db, stubSend(() => ({ errCode: 40003 })), opts());

    expect(s.halted).toBeNull();
    expect(s.byOutcome.worker_bug).toBe(1);
    expect((await redemption(p, c))?.status).toBe("failed");
  });

  it("an unmapped err_code is recorded failed, never success", async () => {
    const p = await insertPlayer(db, 1001);
    const c = await insertCode(db, "CODE_A");
    const s = await runRedemptions(db, stubSend(() => ({ errCode: 49999 })), opts());

    expect(s.byOutcome.unknown).toBe(1);
    expect((await redemption(p, c))?.status).toBe("failed");
  });
});
