import { appendFileSync, closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CodeDeadReason, RedemptionStatus } from "../errcodes.js";

/**
 * The three CSVs that replaced MySQL.
 *
 * Hand-rolled on purpose: the columns are fixed and known, and the operator
 * opens these files in Excel, so the encoder must stay boring and inspectable.
 *
 * Two rules carry the weight that UNIQUE(player_id, code_id) used to:
 *
 *   1. redemptions.csv is APPEND-ONLY during a run. Every attempt is flushed
 *      before the next request goes out, so a crash keeps everything already
 *      done. The file grows duplicates; that is the point.
 *   2. LAST ROW WINS on (fid, code) at load. That reconstructs the same "one
 *      terminal row per pair" semantics the unique index gave us, and makes
 *      compaction a pure tidy-up rather than a correctness requirement.
 *
 * players.csv is READ-ONLY to the worker. The operator edits it in Excel; a
 * background rewrite would clobber their edits mid-session. Player-level flags
 * are derived from the ledger instead (see `flaggedFids` in loop.ts).
 */

export type Player = {
  /** String, not number: fid is a 8-digit+ id that goes straight into the signature. */
  fid: string;
  kid: number;
  nickname: string;
  townCenter: string;
};

export type CodeState = "active" | "dead";

export type GiftCode = {
  code: string;
  sourceId: number | null;
  discoveredAt: string;
  sourceCreatedAt: string | null;
  expiresAt: string | null;
  lastSeenAt: string | null;
  state: CodeState;
  /** 'manual' for seeded history; the rest came from a real err_code verdict. */
  deadReason: CodeDeadReason | "manual" | null;
  deadAt: string | null;
};

export type Redemption = {
  fid: string;
  code: string;
  status: RedemptionStatus;
  errCode: number | null;
  msg: string;
  attempts: number;
  lastAttemptAt: string;
};

const PLAYERS_FILE = "players.csv";
const CODES_FILE = "gift_codes.csv";
const REDEMPTIONS_FILE = "redemptions.csv";

const PLAYER_HEADER = ["fid", "kid", "nickname", "town_center"];
const CODE_HEADER = [
  "code",
  "source_id",
  "discovered_at",
  "source_created_at",
  "expires_at",
  "last_seen_at",
  "state",
  "dead_reason",
  "dead_at",
];
const REDEMPTION_HEADER = ["fid", "code", "status", "err_code", "msg", "attempts", "last_attempt_at"];

/** ISO-8601 UTC, second resolution, `Z` suffix. The one timestamp format here. */
export function nowIso(): string {
  return toIso(new Date().toISOString());
}

/** Feed timestamps carry milliseconds; the CSVs do not. */
export function toIso(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 19)}Z`;
}

/**
 * A CSV write failed because something else holds the file — on Windows that is
 * almost always Excel. Carries the path so the operator is told which file to
 * close, rather than being handed a stack trace.
 */
export class CsvLockedError extends Error {
  constructor(readonly file: string, cause: unknown) {
    super(
      `${file} is locked by another program.\n` +
        `    If it is open in Excel, close it and run again.\n` +
        `    No redemption is lost - every attempt is appended to ${REDEMPTIONS_FILE} as it\n` +
        `    happens, so the next run resumes exactly where this one stopped.`,
    );
    this.name = "CsvLockedError";
    this.cause = cause;
  }
}

const LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function isLock(err: unknown): boolean {
  return err instanceof Error && "code" in err && typeof err.code === "string" && LOCK_CODES.has(err.code);
}

// --- CSV codec --------------------------------------------------------------

/** Quote only when we must: a comma, a quote, or a newline in the value. */
function encodeField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function encodeRow(fields: readonly string[]): string {
  return fields.map(encodeField).join(",");
}

/**
 * Split into records. `openQuote` reports that the text ended inside a quoted
 * field, which — like a missing trailing newline — means the final record was
 * cut off mid-write.
 */
function splitRecords(text: string): { rows: string[][]; openQuote: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let pending = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      quoted = true;
      pending = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      pending = true;
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      pending = false;
    } else if (ch !== "\r") {
      field += ch;
      pending = true;
    }
  }
  if (pending || field !== "") {
    row.push(field);
    rows.push(row);
  }
  return { rows, openQuote: quoted };
}

/**
 * Header-checked read.
 *
 * A truncated FINAL row — the file did not end in a newline, ended inside a
 * quote, or the row is short — is discarded. That is the crash-mid-append case
 * and it must not throw; the row it would have described was never completed.
 * A malformed row anywhere else is real corruption and does throw, because
 * silently dropping an operator's mangled Excel save would lose their data.
 */
function readCsv(path: string, header: readonly string[]): string[][] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    // Excel normally leaves the file readable, but a few programs (and Excel
    // itself mid-save) take a deny-read handle. Same advice applies.
    if (isLock(err)) throw new CsvLockedError(path, err);
    throw new Error(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (text.startsWith("﻿")) text = text.slice(1);

  const { rows, openQuote } = splitRecords(text);
  if (rows.length === 0) throw new Error(`${path} is empty — expected a header row`);

  const got = rows[0] ?? [];
  if (got.join(",") !== header.join(",")) {
    throw new Error(`${path} header changed.\n  expected: ${header.join(",")}\n  got:      ${got.join(",")}`);
  }

  const body = rows.slice(1);
  const tailTruncated = openQuote || (text.length > 0 && !text.endsWith("\n"));
  if (tailTruncated && body.length > 0) body.pop();

  return body.filter((r, i) => {
    if (r.length === header.length) return true;
    // One trailing short row that survived the check above is the same crash.
    if (i === body.length - 1) return false;
    throw new Error(`${path} line ${i + 2}: expected ${header.length} fields, got ${r.length}`);
  });
}

/**
 * Temp file then rename. Rename is atomic, so a crash mid-compaction leaves the
 * previous complete file rather than a half-written one.
 */
function writeAtomic(path: string, header: readonly string[], rows: string[][]): void {
  const tmp = `${path}.tmp`;
  const text = `${[encodeRow(header), ...rows.map(encodeRow)].join("\n")}\n`;
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* the temp file may never have been created */
    }
    if (isLock(err)) throw new CsvLockedError(path, err);
    throw err;
  }
}

// --- field codec ------------------------------------------------------------

const orNull = (v: string): string | null => (v === "" ? null : v);
const fromNull = (v: string | null): string => v ?? "";

function intOrNull(v: string, path: string, what: string): number | null {
  if (v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Error(`${path}: ${what} must be an integer, got ${JSON.stringify(v)}`);
  return n;
}

// --- the store --------------------------------------------------------------

export class Store {
  private constructor(
    readonly dir: string,
    /** Read-only to the worker — the operator owns this file. */
    readonly players: readonly Player[],
    /** Insertion-ordered, so `selectWork` walks codes in file order. */
    readonly codes: Map<string, GiftCode>,
    private readonly ledger: Map<string, Redemption>,
  ) {}

  static load(dir: string): Store {
    return new Store(dir, loadPlayers(dir), loadCodes(dir), loadLedger(dir));
  }

  /** Every deduped ledger row. Last-row-wins was applied at load. */
  redemptions(): Redemption[] {
    return [...this.ledger.values()];
  }

  redemption(fid: string, code: string): Redemption | undefined {
    return this.ledger.get(key(fid, code));
  }

  /**
   * Record one attempt: append first, then update the in-memory view. Appending
   * before anything else in the loop can fail is what makes a crash cost at most
   * the request in flight.
   */
  recordAttempt(row: Omit<Redemption, "attempts" | "lastAttemptAt">, maxAttempts: number): Redemption {
    const prior = this.ledger.get(key(row.fid, row.code));
    const attempts = (prior?.attempts ?? 0) + 1;
    // A pair that stayed transient for maxAttempts runs is retired rather than
    // re-offered forever. Same rule the ON DUPLICATE KEY UPDATE used to apply.
    const status: RedemptionStatus = row.status === "pending" && attempts >= maxAttempts ? "failed" : row.status;

    const next: Redemption = { ...row, status, attempts, lastAttemptAt: nowIso() };
    this.appendRedemption(next);
    this.ledger.set(key(next.fid, next.code), next);
    return next;
  }

  private appendRedemption(r: Redemption): void {
    const path = join(this.dir, REDEMPTIONS_FILE);
    try {
      appendFileSync(path, `${encodeRow(redemptionRow(r))}\n`, "utf8");
    } catch (err) {
      if (isLock(err)) throw new CsvLockedError(path, err);
      throw err;
    }
  }

  /** Fail fast if a CSV we will need to write is locked, BEFORE spending requests. */
  assertWritable(): void {
    for (const file of [CODES_FILE, REDEMPTIONS_FILE]) {
      const path = join(this.dir, file);
      try {
        closeSync(openSync(path, "r+"));
      } catch (err) {
        if (isLock(err)) throw new CsvLockedError(path, err);
        throw err;
      }
    }
  }

  /**
   * Compact: write the deduped set over both files we own. Appends made during
   * the run are already durable, so this is tidy-up — but it is also what keeps
   * redemptions.csv readable in Excel instead of growing one row per attempt.
   */
  save(): void {
    writeAtomic(join(this.dir, CODES_FILE), CODE_HEADER, [...this.codes.values()].map(codeRow));
    writeAtomic(join(this.dir, REDEMPTIONS_FILE), REDEMPTION_HEADER, this.redemptions().map(redemptionRow));
  }
}

/** Case-sensitive by construction: the redemption API treats codes as ascii_bin. */
function key(fid: string, code: string): string {
  return `${fid} ${code}`;
}

function loadPlayers(dir: string): Player[] {
  const path = join(dir, PLAYERS_FILE);
  return readCsv(path, PLAYER_HEADER).map((r) => ({
    fid: r[0] ?? "",
    kid: intOrNull(r[1] ?? "", path, "kid") ?? 0,
    nickname: r[2] ?? "",
    townCenter: r[3] ?? "",
  }));
}

function loadCodes(dir: string): Map<string, GiftCode> {
  const path = join(dir, CODES_FILE);
  const map = new Map<string, GiftCode>();
  for (const r of readCsv(path, CODE_HEADER)) {
    const state = r[6] ?? "";
    if (state !== "active" && state !== "dead") {
      throw new Error(`${path}: code ${r[0]} has state ${JSON.stringify(state)} — expected active or dead`);
    }
    const code = r[0] ?? "";
    map.set(code, {
      code,
      sourceId: intOrNull(r[1] ?? "", path, "source_id"),
      discoveredAt: r[2] ?? "",
      sourceCreatedAt: orNull(r[3] ?? ""),
      expiresAt: orNull(r[4] ?? ""),
      lastSeenAt: orNull(r[5] ?? ""),
      state,
      deadReason: orNull(r[7] ?? "") as GiftCode["deadReason"],
      deadAt: orNull(r[8] ?? ""),
    });
  }
  return map;
}

/** Last row wins — this is the replacement for UNIQUE(player_id, code_id). */
function loadLedger(dir: string): Map<string, Redemption> {
  const path = join(dir, REDEMPTIONS_FILE);
  const map = new Map<string, Redemption>();
  for (const r of readCsv(path, REDEMPTION_HEADER)) {
    const fid = r[0] ?? "";
    const code = r[1] ?? "";
    map.set(key(fid, code), {
      fid,
      code,
      status: (r[2] ?? "pending") as RedemptionStatus,
      errCode: intOrNull(r[3] ?? "", path, "err_code"),
      msg: r[4] ?? "",
      attempts: intOrNull(r[5] ?? "", path, "attempts") ?? 0,
      lastAttemptAt: r[6] ?? "",
    });
  }
  return map;
}

function codeRow(c: GiftCode): string[] {
  return [
    c.code,
    c.sourceId === null ? "" : String(c.sourceId),
    c.discoveredAt,
    fromNull(c.sourceCreatedAt),
    fromNull(c.expiresAt),
    fromNull(c.lastSeenAt),
    c.state,
    fromNull(c.deadReason),
    fromNull(c.deadAt),
  ];
}

function redemptionRow(r: Redemption): string[] {
  return [
    r.fid,
    r.code,
    r.status,
    r.errCode === null ? "" : String(r.errCode),
    r.msg,
    String(r.attempts),
    r.lastAttemptAt,
  ];
}
