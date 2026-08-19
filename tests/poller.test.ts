import { afterEach, describe, expect, it } from "vitest";
import type { FeedCode } from "../src/feed.js";
import { toIso } from "../src/lib/store.js";
import { pollFeed } from "../src/poller.js";
import { makeFixture, type Fixture, type FixtureSpec } from "./helpers/fixture.js";

let fx: Fixture | null = null;

afterEach(() => {
  fx?.cleanup();
  fx = null;
});

function store(spec: FixtureSpec) {
  fx = makeFixture(spec);
  return fx.load();
}

function feedCode(code: string, over: Partial<FeedCode> = {}): FeedCode {
  return { id: 93, code, expiresAt: null, createdAt: "2026-06-04T08:26:33.194Z", ...over };
}

describe("toIso", () => {
  it("drops the milliseconds the feed sends and keeps the UTC Z", () => {
    expect(toIso("2026-06-04T08:26:33.194Z")).toBe("2026-06-04T08:26:33Z");
  });
});

describe("pollFeed — insert", () => {
  it("inserts an unknown code as active with its feed fields", () => {
    const s = store({});
    const summary = pollFeed(s, [feedCode("NEWCODE", { id: 99, expiresAt: "2026-09-01T00:00:00.000Z" })]);

    expect(summary).toEqual({ seen: 1, inserted: 1, resurrected: 0 });
    const c = s.codes.get("NEWCODE");
    expect(c?.state).toBe("active");
    expect(c?.deadReason).toBeNull();
    expect(c?.sourceId).toBe(99);
    expect(c?.sourceCreatedAt).toBe("2026-06-04T08:26:33Z");
    expect(c?.expiresAt).toBe("2026-09-01T00:00:00Z");
    expect(c?.lastSeenAt).not.toBeNull();
  });

  it("keeps a null expiresAt null — null means never expires, not unknown", () => {
    const s = store({});
    pollFeed(s, [feedCode("FOREVER", { expiresAt: null })]);
    expect(s.codes.get("FOREVER")?.expiresAt).toBeNull();
  });

  it("is idempotent — a second poll updates rather than duplicating", () => {
    const s = store({});
    pollFeed(s, [feedCode("SAMECODE")]);
    const second = pollFeed(s, [feedCode("SAMECODE")]);

    expect(second.inserted).toBe(0);
    expect(s.codes.size).toBe(1);
  });

  it("treats codes differing only in case as distinct — the API is case-sensitive", () => {
    const s = store({});
    pollFeed(s, [feedCode("Kingshot888"), feedCode("KINGSHOT888", { id: 94 })]);
    expect(s.codes.size).toBe(2);
  });
});

describe("pollFeed — last_seen_at", () => {
  it("bumps last_seen_at for a code the feed still lists", () => {
    const s = store({ codes: ["SEEN"] });
    expect(s.codes.get("SEEN")?.lastSeenAt).toBeNull();

    pollFeed(s, [feedCode("SEEN")]);
    expect(s.codes.get("SEEN")?.lastSeenAt).not.toBeNull();
  });

  it("leaves codes the feed omits completely alone", () => {
    const s = store({ codes: ["OMITTED"] });
    pollFeed(s, [feedCode("LISTED")]);

    const c = s.codes.get("OMITTED");
    expect(c?.state).toBe("active");
    expect(c?.lastSeenAt).toBeNull();
  });
});

describe("pollFeed — the resurrection rule", () => {
  it("resurrects a dead('manual') code the feed lists again", () => {
    const s = store({ codes: [{ code: "Kingshot888", state: "dead", deadReason: "manual" }] });

    const summary = pollFeed(s, [feedCode("Kingshot888")]);

    expect(summary.resurrected).toBe(1);
    const c = s.codes.get("Kingshot888");
    expect(c?.state).toBe("active");
    expect(c?.deadReason).toBeNull();
    expect(c?.deadAt).toBeNull();
  });

  it("does NOT resurrect a code killed by err_code 40007 (dead_reason='expired')", () => {
    const s = store({ codes: [{ code: "EXPIRED1", state: "dead", deadReason: "expired" }] });

    const summary = pollFeed(s, [feedCode("EXPIRED1")]);

    expect(summary.resurrected).toBe(0);
    const c = s.codes.get("EXPIRED1");
    expect(c?.state).toBe("dead");
    expect(c?.deadReason).toBe("expired");
    expect(c?.deadAt).not.toBeNull();
  });

  it("does NOT resurrect any code killed by a real API verdict", () => {
    const reasons = ["expired", "not_found", "claim_limit", "code_error"];
    const s = store({ codes: reasons.map((r) => ({ code: `DEAD_${r}`, state: "dead" as const, deadReason: r })) });

    const summary = pollFeed(s, reasons.map((r) => feedCode(`DEAD_${r}`)));

    expect(summary.resurrected).toBe(0);
    for (const reason of reasons) {
      const c = s.codes.get(`DEAD_${reason}`);
      expect(c?.state, reason).toBe("dead");
      expect(c?.deadReason, reason).toBe(reason);
    }
  });

  it("still refreshes feed fields on a code it refuses to resurrect", () => {
    const s = store({ codes: [{ code: "EXPIRED2", state: "dead", deadReason: "expired" }] });
    pollFeed(s, [feedCode("EXPIRED2", { id: 77 })]);

    const c = s.codes.get("EXPIRED2");
    expect(c?.sourceId).toBe(77);
    expect(c?.lastSeenAt).not.toBeNull();
    expect(c?.state).toBe("dead");
  });

  it("counts a mixed batch correctly", () => {
    const s = store({
      codes: [
        { code: "MANUAL1", state: "dead", deadReason: "manual" },
        { code: "EXPIRED3", state: "dead", deadReason: "expired" },
        "ALIVE",
      ],
    });

    const summary = pollFeed(s, [
      feedCode("MANUAL1"),
      feedCode("EXPIRED3"),
      feedCode("ALIVE"),
      feedCode("BRANDNEW"),
    ]);

    expect(summary).toEqual({ seen: 4, inserted: 1, resurrected: 1 });
  });
});

describe("pollFeed — persistence", () => {
  it("survives a save/load round trip", () => {
    const s = store({ codes: [{ code: "MANUAL1", state: "dead", deadReason: "manual" }] });
    pollFeed(s, [feedCode("MANUAL1"), feedCode("BRANDNEW", { id: 42 })]);
    s.save();

    const reloaded = fx!.load();
    expect(reloaded.codes.get("MANUAL1")?.state).toBe("active");
    expect(reloaded.codes.get("MANUAL1")?.deadReason).toBeNull();
    expect(reloaded.codes.get("BRANDNEW")?.sourceId).toBe(42);
    expect(reloaded.codes.size).toBe(2);
  });
});
