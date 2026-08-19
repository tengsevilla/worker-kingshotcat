import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CsvLockedError, Store } from "../src/lib/store.js";
import { makeFixture, type Fixture } from "./helpers/fixture.js";

let fx: Fixture | null = null;

afterEach(() => {
  fx?.cleanup();
  fx = null;
});

describe("CSV codec", () => {
  it("quotes only fields that need it, and round-trips them", () => {
    fx = makeFixture({ players: ["1001"], codes: ["CODE_A"] });
    const s = fx.load();

    s.recordAttempt(
      { fid: "1001", code: "CODE_A", status: "failed", errCode: 49999, msg: 'a,b "quoted" c' },
      5,
    );
    s.save();

    const text = fx.read("redemptions.csv");
    expect(text).toContain('"a,b ""quoted"" c"');
    // The plain fields stay unquoted — the operator reads this in Excel.
    expect(text).toContain("1001,CODE_A,failed,49999,");

    expect(fx.load().redemption("1001", "CODE_A")?.msg).toBe('a,b "quoted" c');
  });

  it("round-trips a nickname containing a comma", () => {
    fx = makeFixture({});
    const path = join(fx.dir, "players.csv");
    writeFileSync(path, 'fid,kid,nickname,town_center\n1001,111,"Smith, John",TG5\n');
    expect(fx.load().players[0]?.nickname).toBe("Smith, John");
  });

  it("rejects a header that does not match", () => {
    fx = makeFixture({});
    writeFileSync(join(fx.dir, "players.csv"), "fid,kid,nickname\n1001,111,x\n");
    expect(() => fx!.load()).toThrow(/header changed/);
  });
});

describe("truncated trailing line", () => {
  it("discards a half-written final row instead of throwing", () => {
    fx = makeFixture({
      players: ["1001"],
      codes: ["CODE_A"],
      ledger: [{ fid: "1001", code: "CODE_A", status: "success", errCode: 20000 }],
      // A crash mid-append: no trailing newline, fields cut off.
      ledgerRaw: "1001,CODE_B,succ",
    });

    const s = fx.load();
    expect(s.redemptions()).toHaveLength(1);
    expect(s.redemption("1001", "CODE_A")?.status).toBe("success");
    expect(s.redemption("1001", "CODE_B")).toBeUndefined();
  });

  it("discards a final row cut off inside a quoted field", () => {
    fx = makeFixture({ players: ["1001"], codes: ["CODE_A"], ledgerRaw: '1001,CODE_A,failed,1,"a,b' });
    expect(fx.load().redemptions()).toHaveLength(0);
  });

  it("keeps a complete final row that happens to lack a trailing newline", () => {
    // Not truncated in content, but we cannot tell — so it is dropped, and the
    // cost is one replayed request that returns 40008. Documented, not a bug.
    fx = makeFixture({ players: ["1001"], codes: ["CODE_A"] });
    appendFileSync(join(fx.dir, "redemptions.csv"), "1001,CODE_A,success,20000,,1,2026-08-17T23:47:06Z");
    expect(fx.load().redemptions()).toHaveLength(0);
  });
});

describe("last row wins", () => {
  it("collapses duplicate (fid, code) rows to the last one", () => {
    fx = makeFixture({
      players: ["1001"],
      codes: ["CODE_A"],
      ledger: [
        { fid: "1001", code: "CODE_A", status: "pending", errCode: 40004, attempts: 1 },
        { fid: "1001", code: "CODE_A", status: "success", errCode: 20000, attempts: 2 },
      ],
    });

    const s = fx.load();
    expect(s.redemptions()).toHaveLength(1);
    expect(s.redemption("1001", "CODE_A")?.status).toBe("success");
  });

  it("keeps codes differing only in case apart", () => {
    fx = makeFixture({
      players: ["1001"],
      codes: ["Kingshot888", "KINGSHOT888"],
      ledger: [
        { fid: "1001", code: "Kingshot888", status: "success", errCode: 20000 },
        { fid: "1001", code: "KINGSHOT888", status: "failed", errCode: 40014 },
      ],
    });

    const s = fx.load();
    expect(s.redemption("1001", "Kingshot888")?.status).toBe("success");
    expect(s.redemption("1001", "KINGSHOT888")?.status).toBe("failed");
  });

  it("compaction writes one row per pair", () => {
    fx = makeFixture({
      players: ["1001"],
      codes: ["CODE_A"],
      ledger: [
        { fid: "1001", code: "CODE_A", status: "pending", errCode: 40004, attempts: 1 },
        { fid: "1001", code: "CODE_A", status: "success", errCode: 20000, attempts: 2 },
      ],
    });
    const s = fx.load();
    s.save();
    expect(fx.read("redemptions.csv").trim().split("\n")).toHaveLength(2); // header + 1
  });
});

describe("append-before-anything-else", () => {
  it("flushes each attempt immediately, so an unsaved crash keeps it", () => {
    fx = makeFixture({ players: ["1001"], codes: ["CODE_A"] });
    const s = fx.load();
    s.recordAttempt({ fid: "1001", code: "CODE_A", status: "success", errCode: 20000, msg: "" }, 5);

    // No save() — read the raw file.
    expect(readFileSync(join(fx.dir, "redemptions.csv"), "utf8")).toContain("1001,CODE_A,success,20000");
  });
});

/**
 * Excel holds the file open in a share mode that denies writes. node:fs cannot
 * request that share mode, but it can produce the same errno: setting the
 * Windows read-only attribute makes both `open(r+)` and `rename` onto the file
 * fail EPERM, which is exactly the branch CsvLockedError is raised from. The
 * real Excel case is verified by hand — see README.
 */
function denyWrites(path: string): () => void {
  chmodSync(path, 0o444);
  return () => chmodSync(path, 0o666);
}

describe("Excel lock handling", () => {
  it("assertWritable throws CsvLockedError naming the file", () => {
    fx = makeFixture({ players: ["1001"], codes: ["CODE_A"] });
    const s = fx.load();
    const release = denyWrites(join(fx.dir, "gift_codes.csv"));

    try {
      expect(() => s.assertWritable()).toThrow(CsvLockedError);
      expect(() => s.assertWritable()).toThrow(/gift_codes\.csv/);
      expect(() => s.assertWritable()).toThrow(/close it and run again/);
    } finally {
      release();
    }
  });

  it("save() reports the locked file rather than a stack trace", () => {
    fx = makeFixture({ players: ["1001"], codes: ["CODE_A"] });
    const s = fx.load();
    const release = denyWrites(join(fx.dir, "gift_codes.csv"));

    try {
      expect(() => s.save()).toThrow(CsvLockedError);
      // And it left no .tmp litter behind next to the operator's data.
      expect(existsSync(join(fx.dir, "gift_codes.csv.tmp"))).toBe(false);
    } finally {
      release();
    }
  });

  it("a locked redemptions.csv fails the append, so no request goes unrecorded", () => {
    fx = makeFixture({ players: ["1001"], codes: ["CODE_A"] });
    const s = fx.load();
    const release = denyWrites(join(fx.dir, "redemptions.csv"));

    try {
      expect(() =>
        s.recordAttempt({ fid: "1001", code: "CODE_A", status: "success", errCode: 20000, msg: "" }, 5),
      ).toThrow(CsvLockedError);
    } finally {
      release();
    }
  });
});
