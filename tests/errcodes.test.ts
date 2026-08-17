import { describe, expect, it } from "vitest";
import { ERR_CODES, classify } from "../src/errcodes.js";

describe("errcodes", () => {
  it("20000 is terminal success", () => {
    const e = classify(20000);
    expect(e.outcome).toBe("success");
    expect(e.status).toBe("success");
  });

  it("40008 and 40011 are terminal success", () => {
    for (const code of [40008, 40011]) {
      const e = classify(code);
      expect(e.outcome, `err_code ${code}`).toBe("success");
      expect(e.status, `err_code ${code}`).toBe("already");
    }
  });

  it("err_code 0 is NEVER success", () => {
    for (const msg of ["Sign Error", "time Expired", "", "anything else", undefined]) {
      expect(classify(0, msg).outcome, `msg ${JSON.stringify(msg)}`).not.toBe("success");
    }
  });

  it("EVERY err_code 0 halts and alerts, whatever the msg", () => {
    for (const msg of ["Sign Error", "time Expired", "", "  ", "brand new failure", undefined]) {
      const e = classify(0, msg);
      expect(e.outcome, `msg ${JSON.stringify(msg)}`).toBe("halt");
      expect(e.alert, `msg ${JSON.stringify(msg)}`).toBe(true);
      expect(e.status, `msg ${JSON.stringify(msg)}`).toBe("pending");
    }
  });

  it("0 + 'Sign Error' halts and names the salt rotation", () => {
    const e = classify(0, "Sign Error");
    expect(e.outcome).toBe("halt");
    expect(e.meaning).toMatch(/salt rotated/i);
  });

  it("0 + 'time Expired' halts — retrying clock skew burns the budget", () => {
    const e = classify(0, "time Expired");
    expect(e.outcome).toBe("halt");
    expect(e.meaning).toMatch(/clock skew/i);
    expect(e).not.toHaveProperty("retryAfterMs");
  });

  it("known msg matching is case- and whitespace-insensitive", () => {
    expect(classify(0, "  SIGN ERROR  ").meaning).toBe(classify(0, "Sign Error").meaning);
  });

  it("an unrecognised err_code 0 halts rather than falling through to unknown", () => {
    const e = classify(0, "something new");
    expect(e.outcome).toBe("halt");
    expect(e.outcome).not.toBe("unknown");
    expect(e.status).not.toBe("failed");
    expect(e.meaning).toMatch(/unrecognised/i);
  });

  it("40003 is a worker bug — failed, alerting, never retried", () => {
    const e = classify(40003);
    expect(e.outcome).toBe("worker_bug");
    expect(e.status).toBe("failed");
    expect(e.alert).toBe(true);
    expect(e).not.toHaveProperty("retryAfterMs");
  });

  it("40007 is terminal for the code", () => {
    const e = classify(40007);
    expect(e.outcome).toBe("code_dead");
    expect(e.status).toBe("dead");
    if (e.outcome === "code_dead") expect(e.deadReason).toBe("expired");
  });

  it("maps every code from the verified table", () => {
    const codeDead = [40007, 40014, 40005, 40015];
    const playerDead = [40001, 40020, 40009];
    const ineligible = [40006, 40012, 40017];
    const transient = [40019, 40002, 40004, 40101, 40016];
    const halt = [40100, 40102, 40103];

    for (const c of codeDead) expect(classify(c).outcome, `${c}`).toBe("code_dead");
    for (const c of playerDead) expect(classify(c).outcome, `${c}`).toBe("player_dead");
    for (const c of ineligible) expect(classify(c).outcome, `${c}`).toBe("ineligible");
    for (const c of transient) expect(classify(c).outcome, `${c}`).toBe("transient");
    for (const c of halt) expect(classify(c).outcome, `${c}`).toBe("halt");
    expect(classify(40003).outcome).toBe("worker_bug");

    // 3 success + 4 code_dead + 3 player_dead + 3 ineligible + 5 transient
    // + 3 halt + 1 worker_bug = 22 distinct non-zero codes.
    expect(Object.keys(ERR_CODES)).toHaveLength(22);
  });

  it("only transient entries carry retryAfterMs", () => {
    for (const [code, entry] of Object.entries(ERR_CODES)) {
      const hasDelay = Object.hasOwn(entry, "retryAfterMs");
      expect(hasDelay, `err_code ${code}`).toBe(entry.outcome === "transient");
    }
  });

  it("an unmapped err_code is failed, not success", () => {
    const e = classify(49999);
    expect(e.outcome).toBe("unknown");
    expect(e.status).toBe("failed");
    expect(e.alert).toBe(true);
  });

  it("rate-limit codes park longer than server-busy codes", () => {
    const parked = classify(40019);
    const busy = classify(40004);
    if (parked.outcome === "transient" && busy.outcome === "transient") {
      expect(parked.retryAfterMs).toBeGreaterThan(busy.retryAfterMs);
    } else {
      throw new Error("expected both to be transient");
    }
  });
});
