import type { FeedCode } from "./feed.js";
import { nowIso, toIso, type Store } from "./lib/store.js";

export type PollSummary = {
  /** Codes the feed listed this run. */
  seen: number;
  /** Codes we had never heard of. */
  inserted: number;
  /** Codes that were dead('manual') and are now active again. */
  resurrected: number;
};

/**
 * Upsert every code the feed listed, bumping last_seen_at, then apply the
 * resurrection rule. Codes the feed omits are left completely alone — absence
 * from the feed is not a verdict.
 *
 * THE RESURRECTION RULE, and the whole of it: `deadReason === 'manual'`.
 *
 * Those are the seeded historical codes we never had a verdict on, so the feed
 * listing one is new information. Every other dead_reason — expired /
 * not_found / claim_limit / code_error — came from a real err_code the game API
 * returned, and must NEVER be resurrected. Widening this condition re-attempts
 * codes the API already told us are gone, for all 117 players.
 *
 * Note what the upsert does NOT touch: state, deadReason, deadAt. Feed presence
 * alone must never revive a code — that decision belongs to the rule below and
 * nowhere else.
 */
export function pollFeed(store: Store, codes: FeedCode[]): PollSummary {
  const now = nowIso();
  let inserted = 0;
  let resurrected = 0;

  for (const c of codes) {
    const existing = store.codes.get(c.code);

    if (existing === undefined) {
      store.codes.set(c.code, {
        code: c.code,
        sourceId: c.id,
        discoveredAt: now,
        sourceCreatedAt: toIso(c.createdAt),
        expiresAt: c.expiresAt === null ? null : toIso(c.expiresAt),
        lastSeenAt: now,
        state: "active",
        deadReason: null,
        deadAt: null,
      });
      inserted++;
      continue;
    }

    existing.sourceId = c.id;
    existing.sourceCreatedAt = toIso(c.createdAt);
    existing.expiresAt = c.expiresAt === null ? null : toIso(c.expiresAt);
    existing.lastSeenAt = now;

    if (existing.state === "dead" && existing.deadReason === "manual") {
      existing.state = "active";
      existing.deadReason = null;
      existing.deadAt = null;
      resurrected++;
    }
  }

  return { seen: codes.length, inserted, resurrected };
}
