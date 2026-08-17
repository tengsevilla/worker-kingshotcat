import { describe, expect, it } from "vitest";
import { canonical, sign } from "../src/sign.js";

// A DUMMY salt. The real one lives only in .env and must never enter git.
// What is under test is the canonicalisation algorithm — sort keys,
// encodeURIComponent each value, join k=v&k=v, append salt, MD5 hex — and a
// dummy salt exercises every step of that identically. The digests below were
// computed with THIS salt; changing it invalidates them.
const SALT = "test-salt-not-real";

describe("canonical", () => {
  it("sorts keys alphabetically and joins k=v&k=v", () => {
    expect(canonical({ cdk: "TESTCODE", fid: "23161380", kid: "111", time: "1700000000" })).toBe(
      "cdk=TESTCODE&fid=23161380&kid=111&time=1700000000",
    );
  });

  it("does not depend on insertion order", () => {
    const inOrder = { cdk: "TESTCODE", fid: "23161380", kid: "111", time: "1700000000" };
    const shuffled = { time: "1700000000", kid: "111", cdk: "TESTCODE", fid: "23161380" };
    expect(canonical(shuffled)).toBe(canonical(inOrder));
    expect(sign(shuffled, SALT)).toBe(sign(inOrder, SALT));
  });

  it("percent-encodes values", () => {
    expect(canonical({ cdk: "A B&C" })).toBe("cdk=A%20B%26C");
  });
});

describe("sign", () => {
  it("matches the 4-field vector", () => {
    const payload = { cdk: "TESTCODE", fid: "23161380", kid: "111", time: "1700000000" };
    expect(canonical(payload)).toBe("cdk=TESTCODE&fid=23161380&kid=111&time=1700000000");
    expect(sign(payload, SALT)).toBe("541511f89e573f91a86ebbc03a507ece");
  });

  it("matches the 2-field vector", () => {
    const payload = { fid: "23161380", time: "1700000000" };
    expect(canonical(payload)).toBe("fid=23161380&time=1700000000");
    expect(sign(payload, SALT)).toBe("9087ce01937860312b746fe5494635b9");
  });

  it("treats numeric values the same as their string form", () => {
    expect(sign({ fid: 23161380, time: 1700000000 }, SALT)).toBe(
      sign({ fid: "23161380", time: "1700000000" }, SALT),
    );
  });
});
