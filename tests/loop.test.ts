import { afterEach, describe, expect, it } from "vitest";
import type { Store } from "../src/lib/store.js";
import {
  flaggedFids,
  MAX_ATTEMPTS,
  MAX_RATE_LIMIT_WAITS,
  RATE_LIMIT_WAIT_MS,
  runRedemptions,
  selectWork,
  type LoopOptions,
  type SendFn,
} from "../src/loop.js";
import type { RedeemRequest, RedeemResult } from "../src/redeem.js";
import { makeFixture, type Fixture, type FixtureSpec } from "./helpers/fixture.js";

let fx: Fixture | null = null;

afterEach(() => {
  fx?.cleanup();
  fx = null;
});

function store(spec: FixtureSpec): Store {
  fx = makeFixture(spec);
  return fx.load();
}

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

describe("selectWork", () => {
  it("returns one unit per player x active-code pair", () => {
    const s = store({ players: ["1001", "1002"], codes: ["CODE_A", "CODE_B"] });
    expect(selectWork(s)).toHaveLength(4);
  });

  it("excludes dead codes, flagged players, and terminal rows", () => {
    const s = store({
      players: ["1001", "1002"],
      codes: ["CODE_A", { code: "CODE_DEAD", state: "dead", deadReason: "expired" }],
      ledger: [
        // 1002 was condemned by 40001 — out for every code.
        { fid: "1002", code: "CODE_A", status: "failed", errCode: 40001 },
        // 1001's only live pair is settled.
        { fid: "1001", code: "CODE_A", status: "success", errCode: 20000 },
      ],
    });
    expect(selectWork(s)).toHaveLength(0);
  });

  it("re-offers a pending row until attempts hits MAX_ATTEMPTS", () => {
    const spec: FixtureSpec = {
      players: ["1001"],
      codes: ["CODE_A"],
      ledger: [{ fid: "1001", code: "CODE_A", status: "pending", errCode: 40004, attempts: MAX_ATTEMPTS - 1 }],
    };
    expect(selectWork(store(spec))).toHaveLength(1);
    fx?.cleanup();

    spec.ledger![0]!.attempts = MAX_ATTEMPTS;
    expect(selectWork(store(spec))).toHaveLength(0);
  });

  it("walks codes in file order, players in file order", () => {
    const s = store({ players: ["1001", "1002"], codes: ["ZZZ", "AAA"] });
    expect(selectWork(s).map((u) => `${u.code}/${u.fid}`)).toEqual([
      "ZZZ/1001",
      "ZZZ/1002",
      "AAA/1001",
      "AAA/1002",
    ]);
  });
});

describe("flaggedFids — the derived player flag", () => {
  it("flags a fid for 40001 / 40020 / 40009 and nothing else", () => {
    const s = store({
      players: ["1001", "1002", "1003", "1004"],
      codes: ["CODE_A"],
      ledger: [
        { fid: "1001", code: "CODE_A", status: "failed", errCode: 40001 },
        { fid: "1002", code: "CODE_A", status: "failed", errCode: 40020 },
        { fid: "1003", code: "CODE_A", status: "failed", errCode: 40009 },
        { fid: "1004", code: "CODE_A", status: "ineligible", errCode: 40006 },
      ],
    });
    expect([...flaggedFids(s)].sort()).toEqual(["1001", "1002", "1003"]);
  });

  it("does not write to players.csv — that file is the operator's", async () => {
    const s = store({ players: ["1001"], codes: ["CODE_A", "CODE_B"] });
    const before = fx!.read("players.csv");

    await runRedemptions(s, stubSend(() => ({ errCode: 40020 })), opts());
    s.save();

    expect(fx!.read("players.csv")).toBe(before);
  });
});

describe("runRedemptions — success", () => {
  it("writes a success row per pair and increments attempts", async () => {
    const s = store({ players: ["1001"], codes: ["CODE_A"] });

    const send = stubSend(() => ({ errCode: 20000 }));
    const summary = await runRedemptions(s, send, opts());

    expect(summary.attempted).toBe(1);
    expect(summary.byOutcome.success).toBe(1);
    expect(send.sent[0]).toEqual({ fid: "1001", kid: 111, cdk: "CODE_A" });

    const r = s.redemption("1001", "CODE_A");
    expect(r?.status).toBe("success");
    expect(r?.errCode).toBe(20000);
    expect(r?.attempts).toBe(1);
    expect(r?.lastAttemptAt).not.toBe("");
  });

  it("records 40008 as 'already' — a replay is a success, not a failure", async () => {
    const s = store({ players: ["1001"], codes: ["CODE_A"] });
    await runRedemptions(s, stubSend(() => ({ errCode: 40008, msg: "RECEIVED." })), opts());

    const r = s.redemption("1001", "CODE_A");
    expect(r?.status).toBe("already");
    expect(r?.msg).toBe("RECEIVED.");
  });
});

describe("runRedemptions — code_dead", () => {
  it("kills the code for the WHOLE roster, not just the player attempted", async () => {
    const s = store({ players: ["1001", "1002", "1003"], codes: ["EXPIRED"] });

    const send = stubSend(() => ({ errCode: 40007, msg: "Expired" }));
    const summary = await runRedemptions(s, send, opts());

    // One request total, not three.
    expect(send.sent).toHaveLength(1);
    expect(summary.attempted).toBe(1);
    expect(summary.skipped.deadCode).toBe(2);

    const c = s.codes.get("EXPIRED");
    expect(c?.state).toBe("dead");
    expect(c?.deadReason).toBe("expired");
    expect(c?.deadAt).not.toBeNull();

    // And it stays dead for everyone on the next run, including 1002 and 1003
    // who were never attempted.
    s.save();
    expect(selectWork(fx!.load())).toHaveLength(0);
  });

  it("maps each code-killing err_code to its dead_reason", async () => {
    const expected = { 40007: "expired", 40014: "not_found", 40005: "claim_limit", 40015: "code_error" };
    const s = store({ players: ["1001"], codes: Object.keys(expected).map((e) => `C_${e}`) });

    for (const [errCode, reason] of Object.entries(expected)) {
      await runRedemptions(s, stubSend(() => ({ errCode: Number(errCode) })), opts({ maxRequests: 1 }));
      expect(s.codes.get(`C_${errCode}`)?.deadReason, errCode).toBe(reason);
    }
  });

  it("leaves other codes alive", async () => {
    const s = store({ players: ["1001"], codes: ["AAA_BAD", "ZZZ_GOOD"] });

    await runRedemptions(s, stubSend((req) => ({ errCode: req.cdk === "AAA_BAD" ? 40007 : 20000 })), opts());

    expect(s.codes.get("AAA_BAD")?.state).toBe("dead");
    expect(s.codes.get("ZZZ_GOOD")?.state).toBe("active");
  });
});

describe("runRedemptions — player_dead", () => {
  it("drops the fid from the work list entirely on the next run", async () => {
    const s = store({ players: ["1001", "1002"], codes: ["CODE_A", "CODE_B"] });

    const send = stubSend((req) => ({ errCode: req.fid === "1001" ? 40001 : 20000 }));
    const summary = await runRedemptions(s, send, opts());

    // 1001 is tried once and then skipped for CODE_B in the same run.
    expect(send.sent.filter((r) => r.fid === "1001")).toHaveLength(1);
    expect(summary.skipped.deadPlayer).toBe(1);

    s.save();
    const next = selectWork(fx!.load());
    expect(next.filter((u) => u.fid === "1001")).toHaveLength(0);
    // 1002 finished both codes, so nothing is left at all.
    expect(next).toHaveLength(0);
  });

  it("still leaves other players' work alone", async () => {
    const s = store({ players: ["1001", "1002"], codes: ["CODE_A"] });
    const send = stubSend((req) => ({ errCode: req.fid === "1001" ? 40020 : 20000 }));
    await runRedemptions(s, send, opts());

    expect(send.sent).toHaveLength(2);
    expect(s.redemption("1002", "CODE_A")?.status).toBe("success");
  });

  it("records the pair as failed, not ineligible", async () => {
    const s = store({ players: ["1001"], codes: ["CODE_A"] });
    await runRedemptions(s, stubSend(() => ({ errCode: 40001 })), opts());
    expect(s.redemption("1001", "CODE_A")?.status).toBe("failed");
  });
});

describe("runRedemptions — ineligible", () => {
  it("is terminal for the pair only — other players still get tried", async () => {
    const s = store({ players: ["1001", "1002"], codes: ["CODE_A"] });

    const send = stubSend((req) => ({ errCode: req.fid === "1001" ? 40006 : 20000 }));
    await runRedemptions(s, send, opts());

    expect(send.sent).toHaveLength(2);
    expect(s.redemption("1001", "CODE_A")?.status).toBe("ineligible");
    expect(s.codes.get("CODE_A")?.state).toBe("active");
    expect(flaggedFids(s).has("1001")).toBe(false);
  });
});

describe("runRedemptions — transient", () => {
  it("leaves the row pending and parks the fid, but keeps going for others", async () => {
    const s = store({ players: ["1001", "1002"], codes: ["CODE_A", "CODE_B"] });

    const send = stubSend((req) => ({ errCode: req.fid === "1001" ? 40019 : 20000 }));
    const summary = await runRedemptions(s, send, opts());

    // fid 1001 is tried once then parked for 60s; fid 1002 gets both codes.
    expect(summary.skipped.parkedFid).toBe(1);
    expect(send.sent.filter((r) => r.fid === "1001")).toHaveLength(1);
    expect(send.sent.filter((r) => r.fid === "1002")).toHaveLength(2);

    const r = s.redemption("1001", "CODE_A");
    expect(r?.status).toBe("pending");
    expect(r?.attempts).toBe(1);
  });

  it("retires a pair to 'failed' once attempts reaches MAX_ATTEMPTS", async () => {
    const s = store({
      players: ["1001"],
      codes: ["CODE_A"],
      ledger: [{ fid: "1001", code: "CODE_A", status: "pending", errCode: 40004, attempts: MAX_ATTEMPTS - 1 }],
    });

    await runRedemptions(s, stubSend(() => ({ errCode: 40004 })), opts());

    const r = s.redemption("1001", "CODE_A");
    expect(r?.attempts).toBe(MAX_ATTEMPTS);
    expect(r?.status).toBe("failed");
    expect(selectWork(s)).toHaveLength(0);
  });
});

describe("runRedemptions — halt", () => {
  it("err_code 0 stops the run dead and writes NO redemption row", async () => {
    const s = store({ players: ["1001", "1002", "1003"], codes: ["CODE_A"] });

    const send = stubSend(() => ({ errCode: 0, msg: "Sign Error" }));
    const summary = await runRedemptions(s, send, opts());

    expect(send.sent).toHaveLength(1);
    expect(summary.halted?.entry.outcome).toBe("halt");
    expect(summary.halted?.entry.meaning).toMatch(/salt rotated/i);
    expect(s.redemptions()).toHaveLength(0);

    s.save();
    expect(fx!.read("redemptions.csv").trim().split("\n")).toHaveLength(1); // header only
  });

  it("halts on an unrecognised err_code 0 too", async () => {
    const s = store({ players: ["1001"], codes: ["CODE_A"] });
    const summary = await runRedemptions(s, stubSend(() => ({ errCode: 0, msg: "brand new" })), opts());
    expect(summary.halted).not.toBeNull();
  });

  it("halts on captcha codes — the captcha flow coming back is not routine", async () => {
    for (const errCode of [40100, 40102, 40103]) {
      const s = store({ players: ["1001"], codes: ["CODE_A"] });
      const summary = await runRedemptions(s, stubSend(() => ({ errCode })), opts());
      expect(summary.halted, String(errCode)).not.toBeNull();
      fx?.cleanup();
      fx = null;
    }
  });

  it("does not touch gift_codes on halt", async () => {
    const s = store({ players: ["1001"], codes: ["CODE_A"] });
    await runRedemptions(s, stubSend(() => ({ errCode: 0, msg: "time Expired" })), opts());

    expect(s.codes.get("CODE_A")?.state).toBe("active");
    expect(flaggedFids(s).size).toBe(0);
  });
});

describe("runRedemptions — safety limits", () => {
  it("never sends more than maxRequests", async () => {
    const s = store({ players: Array.from({ length: 20 }, (_, i) => String(3000 + i)), codes: ["CODE_A"] });

    const send = stubSend(() => ({ errCode: 20000 }));
    const summary = await runRedemptions(s, send, opts({ maxRequests: 3 }));

    expect(send.sent).toHaveLength(3);
    expect(summary.capReached).toBe(true);
    expect(summary.workUnits).toBe(20);
  });

  it("onlyFid restricts the run to that one player", async () => {
    const s = store({ players: ["1001", "1002", "1003"], codes: ["CODE_A"] });

    const send = stubSend(() => ({ errCode: 20000 }));
    const summary = await runRedemptions(s, send, opts({ onlyFid: "1002" }));

    expect(send.sent).toEqual([{ fid: "1002", kid: 111, cdk: "CODE_A" }]);
    expect(summary.workUnits).toBe(1);
  });

  it("sends nothing when there is no work", async () => {
    const s = store({});
    const send = stubSend(() => ({ errCode: 20000 }));
    const summary = await runRedemptions(s, send, opts());
    expect(send.sent).toHaveLength(0);
    expect(summary.attempted).toBe(0);
  });
});

describe("runRedemptions — the per-IP window", () => {
  const fids = (n: number): string[] => Array.from({ length: n }, (_, i) => String(3000 + i));

  /**
   * Records what the loop slept for. Time is never advanced for real — the
   * loop's sleep is injected, so a 65s window wait resolves instantly and is
   * recorded instead of being served by a timer.
   */
  function sleeps() {
    const all: number[] = [];
    return {
      sleep: async (ms: number): Promise<void> => void all.push(ms),
      windowWaits: (): number[] => all.filter((ms) => ms === RATE_LIMIT_WAIT_MS),
    };
  }

  /**
   * A fake IP budget on top of that: `budget` requests per window, refilled by
   * a wait of RATE_LIMIT_WAIT_MS.
   */
  function windowSim(budget: number, refills = true) {
    let remaining = budget;
    const rec = sleeps();
    const send = stubSend(() => {
      remaining--;
      return { errCode: 20000, rateLimitRemaining: Math.max(0, remaining) };
    });
    const sleep = async (ms: number): Promise<void> => {
      await rec.sleep(ms);
      if (ms === RATE_LIMIT_WAIT_MS && refills) remaining = budget;
    };
    return { send, sleep, windowWaits: rec.windowWaits };
  }

  it("waits out the window and finishes the work instead of ending the run", async () => {
    const s = store({ players: fids(10), codes: ["CODE_A"] });
    // Budget of 5 leaves 4, 3, 2 — the floor is 2, so three sends per window.
    const sim = windowSim(5);

    const summary = await runRedemptions(s, sim.send, opts({ sleep: sim.sleep }));

    // All ten pairs done, across four windows, in one run.
    expect(summary.workUnits).toBe(10);
    expect(summary.attempted).toBe(10);
    expect(sim.send.sent).toHaveLength(10);
    expect(summary.byOutcome.success).toBe(10);
    expect(s.redemptions()).toHaveLength(10);

    // It paused rather than stopped, and stayed inside the bound.
    expect(summary.rateLimitStop).toBe(false);
    expect(summary.rateLimitWaits).toBe(3);
    expect(sim.windowWaits()).toEqual([RATE_LIMIT_WAIT_MS, RATE_LIMIT_WAIT_MS, RATE_LIMIT_WAIT_MS]);
    expect(summary.rateLimitWaits).toBeLessThanOrEqual(MAX_RATE_LIMIT_WAITS);
  });

  it("gives up after MAX_RATE_LIMIT_WAITS when the budget never recovers", async () => {
    const s = store({ players: fids(MAX_RATE_LIMIT_WAITS + 5), codes: ["CODE_A"] });
    // refills: false — every response reports the budget still on the floor.
    const sim = windowSim(1, false);

    const summary = await runRedemptions(s, sim.send, opts({ sleep: sim.sleep }));

    expect(summary.rateLimitWaits).toBe(MAX_RATE_LIMIT_WAITS);
    expect(sim.windowWaits()).toHaveLength(MAX_RATE_LIMIT_WAITS);
    expect(summary.rateLimitStop).toBe(true);
    // One send to discover the floor, then one confirming send per wait.
    expect(sim.send.sent).toHaveLength(MAX_RATE_LIMIT_WAITS + 1);
    expect(summary.attempted).toBeLessThan(summary.workUnits);
  });

  it("does not wait for a unit it skips — only a real send costs a wait", async () => {
    const s = store({ players: fids(4), codes: ["CODE_A"] });
    // First response kills the code AND reports the floor: the remaining three
    // units are skipped, so the run ends without ever waiting.
    const rec = sleeps();
    const send = stubSend(() => ({ errCode: 40007, rateLimitRemaining: 0 }));

    const summary = await runRedemptions(s, send, opts({ sleep: rec.sleep }));

    expect(summary.skipped.deadCode).toBe(3);
    expect(summary.rateLimitWaits).toBe(0);
    expect(rec.windowWaits()).toHaveLength(0);
  });

  it("a per-fid 40019 parks that fid only — it never triggers a window wait", async () => {
    const s = store({ players: ["1001", "1002"], codes: ["CODE_A", "CODE_B"] });
    const rec = sleeps();
    const send = stubSend((req) => ({ errCode: req.fid === "1001" ? 40019 : 20000, rateLimitRemaining: 29 }));

    const summary = await runRedemptions(s, send, opts({ sleep: rec.sleep }));

    expect(summary.skipped.parkedFid).toBe(1);
    expect(summary.rateLimitWaits).toBe(0);
    expect(rec.windowWaits()).toHaveLength(0);
  });
});

describe("runRedemptions — unmapped and worker-bug codes", () => {
  it("40003 is our bug: failed, terminal, run continues", async () => {
    const s = store({ players: ["1001"], codes: ["CODE_A"] });
    const summary = await runRedemptions(s, stubSend(() => ({ errCode: 40003 })), opts());

    expect(summary.halted).toBeNull();
    expect(summary.byOutcome.worker_bug).toBe(1);
    expect(s.redemption("1001", "CODE_A")?.status).toBe("failed");
  });

  it("an unmapped err_code is recorded failed, never success", async () => {
    const s = store({ players: ["1001"], codes: ["CODE_A"] });
    const summary = await runRedemptions(s, stubSend(() => ({ errCode: 49999 })), opts());

    expect(summary.byOutcome.unknown).toBe(1);
    expect(s.redemption("1001", "CODE_A")?.status).toBe("failed");
  });
});

describe("resume — the replacement for UNIQUE(player_id, code_id)", () => {
  it("a second run does no work for pairs already terminal", async () => {
    const spec: FixtureSpec = { players: ["1001", "1002", "1003"], codes: ["CODE_A", "CODE_B"] };
    const first = store(spec);

    const send1 = stubSend(() => ({ errCode: 20000 }));
    await runRedemptions(first, send1, opts());
    first.save();
    expect(send1.sent).toHaveLength(6);

    // Fresh Store off the same files — exactly what the next scheduled run does.
    const second = fx!.load();
    const send2 = stubSend(() => ({ errCode: 20000 }));
    const summary = await runRedemptions(second, send2, opts());

    expect(summary.workUnits).toBe(0);
    expect(send2.sent).toHaveLength(0);
  });

  it("resumes mid-run: pairs done before a crash are not retried", async () => {
    const s = store({ players: ["1001", "1002", "1003", "1004"], codes: ["CODE_A"] });

    // Cap the first run at 2, as a rate-limit stop or crash would.
    await runRedemptions(s, stubSend(() => ({ errCode: 20000 })), opts({ maxRequests: 2 }));

    // No save() — the appends alone must carry the progress.
    const resumed = fx!.load();
    const send = stubSend(() => ({ errCode: 20000 }));
    await runRedemptions(resumed, send, opts());

    expect(send.sent.map((r) => r.fid)).toEqual(["1003", "1004"]);
  });

  it("a pending pair IS retried — only terminal rows are skipped", async () => {
    const s = store({ players: ["1001"], codes: ["CODE_A"] });
    await runRedemptions(s, stubSend(() => ({ errCode: 40004 })), opts());
    s.save();

    const send = stubSend(() => ({ errCode: 20000 }));
    await runRedemptions(fx!.load(), send, opts());
    expect(send.sent).toHaveLength(1);
  });
});
