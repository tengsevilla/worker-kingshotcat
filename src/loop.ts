import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { classify, type ErrCodeEntry, type Outcome } from "./errcodes.js";
import type { RedeemRequest, RedeemResult } from "./redeem.js";

/** Give up on a pending pair after this many attempts. */
export const MAX_ATTEMPTS = 5;

/**
 * Stop the run when the API says this few requests remain in its window.
 * The window LENGTH is unknown (never probed), so we cannot wait it out —
 * the only safe move is to stop and let the next cron tick pick up the rest.
 * The UNIQUE(player_id, code_id) row is the progress marker; nothing is lost.
 */
export const RATE_LIMIT_FLOOR = 2;

/**
 * THE WORK QUERY — row form, copied from the canonical block at the foot of
 * db/schema.sql. That file is the one home for it; change it there first.
 */
const WORK_QUERY = `
  SELECT p.id AS player_id, p.fid, p.kid, c.id AS code_id, c.code
  FROM       players    p
  JOIN       gift_codes c ON c.state = 'active'
  LEFT JOIN  redemptions r ON r.player_id = p.id AND r.code_id = c.id
  WHERE      p.state = 'active'
    AND (r.id IS NULL OR (r.status = 'pending' AND r.attempts < ?))
  ORDER BY   c.id, p.id
`;

/**
 * `attempts` is read BEFORE it is incremented: MySQL evaluates ON DUPLICATE KEY
 * UPDATE assignments left to right, and `status` is assigned first, so
 * `attempts + 1` there is the count this attempt will land on. That is what
 * retires a pair that stayed transient for MAX_ATTEMPTS runs — schema.sql lists
 * "attempts exhausted" as a cause of 'failed'.
 *
 * VALUES() is deprecated in MySQL 8.0.20+ but is the only form MariaDB 11.4
 * (the dev server) and MySQL 8 both accept.
 */
const UPSERT_REDEMPTION = `
  INSERT INTO redemptions (player_id, code_id, status, err_code, msg, attempts, last_attempt_at)
  VALUES (?, ?, ?, ?, ?, 1, UTC_TIMESTAMP())
  ON DUPLICATE KEY UPDATE
    status          = IF(VALUES(status) = 'pending' AND attempts + 1 >= ?, 'failed', VALUES(status)),
    err_code        = VALUES(err_code),
    msg             = VALUES(msg),
    attempts        = attempts + 1,
    last_attempt_at = UTC_TIMESTAMP()
`;

const KILL_CODE = `
  UPDATE gift_codes
  SET    state = 'dead', dead_reason = ?, dead_at = UTC_TIMESTAMP()
  WHERE  id = ? AND state = 'active'
`;

const FLAG_PLAYER = `
  UPDATE players
  SET    state = ?, state_reason = ?
  WHERE  id = ? AND state = 'active'
`;

export type WorkUnit = {
  playerId: number;
  /** String, not number: fid is BIGINT UNSIGNED and goes straight into the signature. */
  fid: string;
  kid: number;
  codeId: number;
  code: string;
};

/** The HTTP layer, injected so tests can stub it and dry runs can omit it. */
export type SendFn = (req: RedeemRequest) => Promise<RedeemResult>;

export type LoopOptions = {
  maxRequests: number;
  delayMs: number;
  /** Restrict the run to one fid. Used for live smoke tests. */
  onlyFid: string | null;
  sleep?: (ms: number) => Promise<void>;
};

export type LoopSummary = {
  workUnits: number;
  attempted: number;
  byOutcome: Record<Outcome, number>;
  skipped: { deadCode: number; deadPlayer: number; parkedFid: number };
  capReached: boolean;
  rateLimitStop: boolean;
  halted: { unit: WorkUnit; entry: ErrCodeEntry; result: RedeemResult } | null;
};

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function selectWork(db: Pool, maxAttempts: number = MAX_ATTEMPTS): Promise<WorkUnit[]> {
  const [rows] = await db.query<RowDataPacket[]>(WORK_QUERY, [maxAttempts]);
  return rows.map((r) => ({
    playerId: Number(r.player_id),
    fid: String(r.fid),
    kid: Number(r.kid),
    codeId: Number(r.code_id),
    code: String(r.code),
  }));
}

function emptyOutcomes(): Record<Outcome, number> {
  return {
    success: 0,
    code_dead: 0,
    player_dead: 0,
    ineligible: 0,
    transient: 0,
    halt: 0,
    worker_bug: 0,
    unknown: 0,
  };
}

/**
 * Send one request per outstanding work unit and apply the verdict.
 *
 * Three in-run memories keep us from spending requests we already know the
 * answer to: a code the API called dead is dead for everyone, a player it
 * called missing is missing for every code, and a rate-limited fid stays
 * parked while other players carry on.
 */
export async function runRedemptions(db: Pool, send: SendFn, opts: LoopOptions): Promise<LoopSummary> {
  const sleep = opts.sleep ?? realSleep;
  const all = await selectWork(db);
  const work = opts.onlyFid === null ? all : all.filter((u) => u.fid === opts.onlyFid);

  const summary: LoopSummary = {
    workUnits: work.length,
    attempted: 0,
    byOutcome: emptyOutcomes(),
    skipped: { deadCode: 0, deadPlayer: 0, parkedFid: 0 },
    capReached: false,
    rateLimitStop: false,
    halted: null,
  };

  const deadCodes = new Set<number>();
  const deadPlayers = new Set<number>();
  const parkedUntil = new Map<string, number>();

  for (const unit of work) {
    if (summary.attempted >= opts.maxRequests) {
      summary.capReached = true;
      break;
    }
    if (deadCodes.has(unit.codeId)) {
      summary.skipped.deadCode++;
      continue;
    }
    if (deadPlayers.has(unit.playerId)) {
      summary.skipped.deadPlayer++;
      continue;
    }
    const until = parkedUntil.get(unit.fid);
    if (until !== undefined && Date.now() < until) {
      summary.skipped.parkedFid++;
      continue;
    }

    if (summary.attempted > 0) await sleep(opts.delayMs);
    summary.attempted++;

    const result = await send({ fid: unit.fid, kid: unit.kid, cdk: unit.code });
    const entry = classify(result.errCode, result.msg);
    summary.byOutcome[entry.outcome]++;

    // Halt writes NOTHING. A systemic failure says nothing about this pair, and
    // recording it would burn one of the pair's MAX_ATTEMPTS for someone else's
    // problem. The log is the forensic record.
    if (entry.outcome === "halt") {
      summary.halted = { unit, entry, result };
      break;
    }

    await db.query<ResultSetHeader>(UPSERT_REDEMPTION, [
      unit.playerId,
      unit.codeId,
      entry.status,
      result.errCode,
      result.msg.slice(0, 255),
      MAX_ATTEMPTS,
    ]);

    if (entry.outcome === "code_dead") {
      deadCodes.add(unit.codeId);
      await db.query<ResultSetHeader>(KILL_CODE, [entry.deadReason, unit.codeId]);
    }

    if (entry.outcome === "player_dead") {
      deadPlayers.add(unit.playerId);
      await db.query<ResultSetHeader>(FLAG_PLAYER, [
        entry.playerState,
        `err_code ${result.errCode}: ${entry.meaning}`.slice(0, 255),
        unit.playerId,
      ]);
    }

    // Park the fid rather than sleeping the whole run: the rate limit that
    // fires on 40019/40002 is per-fid, so every other player is still fair
    // game. Server-busy codes carry a short park and are paced by delayMs.
    if (entry.outcome === "transient") {
      parkedUntil.set(unit.fid, Date.now() + entry.retryAfterMs);
    }

    if (result.rateLimitRemaining !== null && result.rateLimitRemaining <= RATE_LIMIT_FLOOR) {
      summary.rateLimitStop = true;
      break;
    }
  }

  return summary;
}
