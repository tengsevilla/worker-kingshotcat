import { classify, ERR_CODES, type ErrCodeEntry, type Outcome } from "./errcodes.js";
import { nowIso, type Store } from "./lib/store.js";
import type { RedeemRequest, RedeemResult } from "./redeem.js";

/** Give up on a pending pair after this many attempts. */
export const MAX_ATTEMPTS = 5;

/**
 * Stop the run when the API says this few requests remain in its window.
 * The window LENGTH is unknown (never probed), so we cannot wait it out —
 * the only safe move is to stop and let the next scheduled run pick up the
 * rest. The appended ledger row is the progress marker; nothing is lost.
 */
export const RATE_LIMIT_FLOOR = 2;

/**
 * The err_codes that condemn a ROSTER ENTRY rather than a code or a pair.
 * Derived from the table in errcodes.ts so there is one source of truth —
 * 40001 / 40020 / 40009 are not restated here.
 */
const PLAYER_FLAG_ERR_CODES: ReadonlySet<number> = new Set(
  Object.entries(ERR_CODES)
    .filter(([, entry]) => entry.outcome === "player_dead")
    .map(([code]) => Number(code)),
);

export type WorkUnit = {
  /** String, not number: fid goes straight into the signature. */
  fid: string;
  kid: number;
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

/**
 * Roster entries the ledger has already condemned.
 *
 * players.csv has no state column and the worker never writes to it — the
 * operator owns that file in Excel. So the flag is DERIVED: one 40001 / 40020 /
 * 40009 anywhere in the ledger takes that fid out of the work list entirely,
 * for every code, not just the one that failed. That is the same reach the
 * `players.state` column had, without a background rewrite that would clobber
 * the operator's edits.
 */
export function flaggedFids(store: Store): Set<string> {
  const flagged = new Set<string>();
  for (const r of store.redemptions()) {
    if (r.errCode !== null && PLAYER_FLAG_ERR_CODES.has(r.errCode)) flagged.add(r.fid);
  }
  return flagged;
}

/**
 * THE WORK LIST: every active code x every unflagged player, minus pairs the
 * ledger has already settled. Code-major order, matching the old
 * `ORDER BY c.id, p.id` — codes in gift_codes.csv order, players in
 * players.csv order.
 */
export function selectWork(store: Store, maxAttempts: number = MAX_ATTEMPTS): WorkUnit[] {
  const flagged = flaggedFids(store);
  const work: WorkUnit[] = [];

  for (const code of store.codes.values()) {
    if (code.state !== "active") continue;
    for (const player of store.players) {
      if (flagged.has(player.fid)) continue;
      const prior = store.redemption(player.fid, code.code);
      // Undefined = never tried. Anything terminal stays settled; only a
      // 'pending' row with attempts left is offered again.
      if (prior !== undefined && !(prior.status === "pending" && prior.attempts < maxAttempts)) continue;
      work.push({ fid: player.fid, kid: player.kid, code: code.code });
    }
  }
  return work;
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
export async function runRedemptions(store: Store, send: SendFn, opts: LoopOptions): Promise<LoopSummary> {
  const sleep = opts.sleep ?? realSleep;
  const all = selectWork(store);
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

  const deadCodes = new Set<string>();
  const deadPlayers = new Set<string>();
  const parkedUntil = new Map<string, number>();

  for (const unit of work) {
    if (summary.attempted >= opts.maxRequests) {
      summary.capReached = true;
      break;
    }
    if (deadCodes.has(unit.code)) {
      summary.skipped.deadCode++;
      continue;
    }
    if (deadPlayers.has(unit.fid)) {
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

    // Appended to redemptions.csv here, before anything else can fail.
    store.recordAttempt(
      { fid: unit.fid, code: unit.code, status: entry.status, errCode: result.errCode, msg: result.msg.slice(0, 255) },
      MAX_ATTEMPTS,
    );

    if (entry.outcome === "code_dead") {
      deadCodes.add(unit.code);
      const code = store.codes.get(unit.code);
      if (code !== undefined && code.state === "active") {
        code.state = "dead";
        code.deadReason = entry.deadReason;
        code.deadAt = nowIso();
      }
    }

    // No players.csv write: the flag is derived from the ledger row just
    // appended, so the next run skips this fid for every code on its own.
    if (entry.outcome === "player_dead") deadPlayers.add(unit.fid);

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
