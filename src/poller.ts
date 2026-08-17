import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { FeedCode } from "./feed.js";

export type PollSummary = {
  /** Codes the feed listed this run. */
  seen: number;
  /** Codes we had never heard of. */
  inserted: number;
  /** Codes that were dead('manual') and are now active again. */
  resurrected: number;
};

/**
 * ISO-8601 with milliseconds -> MySQL DATETIME. The columns have no fractional
 * part and the pool runs with dateStrings, so we hand over a UTC wall-clock
 * string and the process timezone can never shift it.
 */
export function toMysqlDatetime(iso: string): string {
  return new Date(iso).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Note what this does NOT touch: state, dead_reason, dead_at. Feed presence
 * alone must never revive a code — that decision is RESURRECT's alone, and it
 * is one statement with one WHERE clause so it can be read in full.
 */
const UPSERT = `
  INSERT INTO gift_codes (code, source_id, source_created_at, expires_at, last_seen_at, state)
  VALUES (?, ?, ?, ?, UTC_TIMESTAMP(), 'active')
  ON DUPLICATE KEY UPDATE
    source_id         = VALUES(source_id),
    source_created_at = VALUES(source_created_at),
    expires_at        = VALUES(expires_at),
    last_seen_at      = UTC_TIMESTAMP()
`;

/**
 * THE RESURRECTION RULE, and the whole of it.
 *
 * `dead_reason = 'manual'` is the entire safety property. Those are the seeded
 * historical codes we never had a verdict on, so the feed listing one is new
 * information. Every other dead_reason -- expired / not_found / claim_limit /
 * code_error -- came from a real err_code the game API returned, and must NEVER
 * be resurrected. Widening this WHERE clause re-attempts codes the API already
 * told us are gone, for all 117 players.
 */
const RESURRECT = `
  UPDATE gift_codes
  SET    state = 'active', dead_reason = NULL, dead_at = NULL
  WHERE  code = ? AND state = 'dead' AND dead_reason = 'manual'
`;

/**
 * Upsert every code the feed listed, bumping last_seen_at, then apply the
 * resurrection rule. Codes the feed omits are left completely alone — absence
 * from the feed is not a verdict.
 */
export async function pollFeed(db: Pool, codes: FeedCode[]): Promise<PollSummary> {
  let inserted = 0;
  let resurrected = 0;

  for (const c of codes) {
    // Ask outright rather than reading it off affectedRows. Measured on MariaDB
    // 11.4: an insert and a no-change update BOTH report affectedRows = 1 (a
    // second poll inside the same second changes nothing, since last_seen_at
    // only has second resolution). The two are not distinguishable that way.
    const [existing] = await db.query<RowDataPacket[]>("SELECT id FROM gift_codes WHERE code = ?", [c.code]);
    if (existing.length === 0) inserted++;

    await db.query<ResultSetHeader>(UPSERT, [
      c.code,
      c.id,
      toMysqlDatetime(c.createdAt),
      c.expiresAt === null ? null : toMysqlDatetime(c.expiresAt),
    ]);

    // Unambiguous: the WHERE clause requires state='dead', so a match always
    // changes state and affectedRows > 0 means exactly "this one was revived".
    const [res] = await db.query<ResultSetHeader>(RESURRECT, [c.code]);
    if (res.affectedRows > 0) resurrected++;
  }

  return { seen: codes.length, inserted, resurrected };
}
