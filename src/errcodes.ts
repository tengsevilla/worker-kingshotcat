/**
 * err_code -> outcome map for the Century Games redemption API.
 *
 * Transcribed from CLAUDE.md's verified state machine. `err_code` is the ONLY
 * field to branch on — the sibling `code` field is `1` even for
 * successful-equivalent responses.
 *
 * `err_code: 0` is the generic FAILURE bucket, never success. Success is 20000.
 * The two zero cases are told apart by `msg`.
 */

/** `redemptions.status` enum, straight from db/schema.sql. */
export type RedemptionStatus =
  | "pending"
  | "success"
  | "already"
  | "ineligible"
  | "dead"
  | "failed";

/** `gift_codes.dead_reason` enum, straight from db/schema.sql. */
export type CodeDeadReason = "expired" | "not_found" | "claim_limit" | "code_error";

/** `players.state` enum values a redemption response can drive us into. */
export type PlayerDeadState = "not_found" | "wrong_kingdom" | "disabled";

export type Outcome =
  /** Terminal success — nothing more to do for this pair, ever. */
  | "success"
  /** Terminal for the CODE — stop trying it for everyone. */
  | "code_dead"
  /** Terminal for the ROSTER ENTRY — flag the player. */
  | "player_dead"
  /** Terminal for THIS PAIR only — other players may still be eligible. */
  | "ineligible"
  /** Retry later; leave the row pending. */
  | "transient"
  /** Stop the whole run and alert a human. */
  | "halt"
  /** We sent a malformed request. Terminal — retrying sends the same bad request. */
  | "worker_bug"
  /** Unmapped err_code — record it and move on so a new code can't wedge the run. */
  | "unknown";

type Base = {
  readonly meaning: string;
  /** What to write to `redemptions.status`. */
  readonly status: RedemptionStatus;
  /** Needs a human to look at it. */
  readonly alert: boolean;
};

export type ErrCodeEntry = Base &
  (
    | { readonly outcome: "success" }
    | { readonly outcome: "code_dead"; readonly deadReason: CodeDeadReason }
    | { readonly outcome: "player_dead"; readonly playerState: PlayerDeadState }
    | { readonly outcome: "ineligible" }
    | { readonly outcome: "transient"; readonly retryAfterMs: number }
    | { readonly outcome: "halt" }
    | { readonly outcome: "worker_bug" }
    | { readonly outcome: "unknown" }
  );

const SHORT_BACKOFF_MS = 2_000;
const FID_PARK_MS = 60_000;

/**
 * The 22 distinct non-zero err_codes from the verified table. `0` is handled
 * separately by `classifyZero` — every zero halts the run.
 */
export const ERR_CODES: Readonly<Record<number, ErrCodeEntry>> = {
  // --- terminal success -----------------------------------------------------
  20000: { outcome: "success", status: "success", meaning: "Redeemed successfully", alert: false },
  40008: { outcome: "success", status: "already", meaning: "Already claimed", alert: false },
  40011: { outcome: "success", status: "already", meaning: "Same code type already redeemed", alert: false },

  // --- terminal for the code ------------------------------------------------
  40007: { outcome: "code_dead", status: "dead", meaning: "Code expired", deadReason: "expired", alert: false },
  40014: { outcome: "code_dead", status: "dead", meaning: "Code not found", deadReason: "not_found", alert: false },
  40005: { outcome: "code_dead", status: "dead", meaning: "Claim limit reached", deadReason: "claim_limit", alert: false },
  40015: { outcome: "code_dead", status: "dead", meaning: "Code error", deadReason: "code_error", alert: false },

  // --- terminal for the roster entry ---------------------------------------
  40001: { outcome: "player_dead", status: "failed", meaning: "Player not found", playerState: "not_found", alert: false },
  40020: { outcome: "player_dead", status: "failed", meaning: "Wrong kingdom", playerState: "wrong_kingdom", alert: false },
  40009: { outcome: "player_dead", status: "failed", meaning: "Bad character in player id", playerState: "disabled", alert: false },

  // --- our bug, not theirs --------------------------------------------------
  // "Please enter a Gift Code first" — we sent an empty cdk. Never retry: the
  // retry would send the same empty cdk. Fix the caller.
  40003: { outcome: "worker_bug", status: "failed", meaning: "Empty gift code sent — worker bug", alert: true },

  // --- terminal for this player-code pair only ------------------------------
  40006: { outcome: "ineligible", status: "ineligible", meaning: "Town-centre level too low", alert: false },
  40012: { outcome: "ineligible", status: "ineligible", meaning: "Account too new", alert: false },
  40017: { outcome: "ineligible", status: "ineligible", meaning: "Not eligible for this code", alert: false },

  // --- transient ------------------------------------------------------------
  40019: { outcome: "transient", status: "pending", meaning: "Rate limited for this fid", retryAfterMs: FID_PARK_MS, alert: false },
  40002: { outcome: "transient", status: "pending", meaning: "Rate limited for this fid", retryAfterMs: FID_PARK_MS, alert: false },
  40004: { outcome: "transient", status: "pending", meaning: "Server busy", retryAfterMs: SHORT_BACKOFF_MS, alert: false },
  40101: { outcome: "transient", status: "pending", meaning: "Server busy", retryAfterMs: SHORT_BACKOFF_MS, alert: false },
  // Ambiguous: rewards sent later. Treat as success-pending — a replay returns 40008.
  40016: { outcome: "transient", status: "pending", meaning: "Busy, rewards sent later", retryAfterMs: SHORT_BACKOFF_MS, alert: false },

  // --- halt the run ---------------------------------------------------------
  // Should never fire. If one does, the captcha flow is back.
  40100: { outcome: "halt", status: "pending", meaning: "Captcha required", alert: true },
  40102: { outcome: "halt", status: "pending", meaning: "Captcha invalid", alert: true },
  40103: { outcome: "halt", status: "pending", meaning: "Captcha expired", alert: true },
};

/**
 * Known `msg` values for `err_code: 0`, keyed lowercased for case-insensitive
 * lookup. These only refine the human-readable reason — they do NOT change the
 * outcome, because every zero halts.
 *
 *   "Sign Error"   the salt rotated; every later signature is wrong too
 *   "time Expired" clock skew, or `time` sent in ms instead of unix SECONDS
 */
export const ZERO_MEANINGS: Readonly<Record<string, string>> = {
  "sign error": "Sign Error — salt rotated",
  "time expired": "time Expired — clock skew or wrong time unit",
};

/**
 * `err_code: 0` is the systemic-failure bucket: the request itself was rejected
 * before the code was ever looked at, so it fails identically for all 117
 * players. Retrying just burns the 30-request budget, and marking the roster
 * 'failed' would be a lie about 117 players.
 *
 * An UNRECOGNISED zero is more alarming than a recognised one, not less — a new
 * systemic rejection we have never seen. So it halts too.
 */
function classifyZero(msg?: string): ErrCodeEntry {
  const key = (msg ?? "").trim().toLowerCase();
  const known = ZERO_MEANINGS[key];
  return {
    outcome: "halt",
    status: "pending",
    meaning: known ?? `Unrecognised err_code 0${key ? `: ${msg}` : " (no msg)"}`,
    alert: true,
  };
}

const UNKNOWN: ErrCodeEntry = {
  outcome: "unknown",
  status: "failed",
  meaning: "Unmapped err_code",
  alert: true,
};

/**
 * Resolve an API response to its outcome. `msg` is only consulted for
 * `err_code: 0`, and even there it only refines the reason text — every zero
 * halts regardless.
 */
export function classify(errCode: number, msg?: string): ErrCodeEntry {
  if (errCode === 0) return classifyZero(msg);
  return ERR_CODES[errCode] ?? UNKNOWN;
}
