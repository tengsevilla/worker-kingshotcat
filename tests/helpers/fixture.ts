import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/lib/store.js";

/**
 * A throwaway data directory with the three CSVs in it.
 *
 * No database, no fixtures to clean up between files — each test gets its own
 * temp directory and the OS reclaims it. The real data/ directory is never
 * touched; nothing here knows its path.
 */

const PLAYER_HEADER = "fid,kid,nickname,town_center";
const CODE_HEADER =
  "code,source_id,discovered_at,source_created_at,expires_at,last_seen_at,state,dead_reason,dead_at";
const REDEMPTION_HEADER = "fid,code,status,err_code,msg,attempts,last_attempt_at";

const DISCOVERED = "2026-08-17T15:44:44Z";

export type CodeFixture = {
  code: string;
  state?: "active" | "dead";
  deadReason?: string;
  sourceId?: number;
};

export type LedgerFixture = {
  fid: string;
  code: string;
  status: string;
  errCode?: number | "";
  msg?: string;
  attempts?: number;
};

export type FixtureSpec = {
  /** fids; kid defaults to 111 for all of them. */
  players?: string[];
  codes?: (string | CodeFixture)[];
  ledger?: LedgerFixture[];
  /** Appended verbatim after the ledger rows — used for truncation tests. */
  ledgerRaw?: string;
};

export type Fixture = {
  dir: string;
  load(): Store;
  read(file: string): string;
  cleanup(): void;
};

export function makeFixture(spec: FixtureSpec = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "kingshotcat-"));

  const players = (spec.players ?? []).map((fid) => `${fid},111,player ${fid},TG5`);
  writeFileSync(join(dir, "players.csv"), [PLAYER_HEADER, ...players].join("\n") + (players.length ? "\n" : "\n"));

  const codes = (spec.codes ?? []).map((c, i) => {
    const f: CodeFixture = typeof c === "string" ? { code: c } : c;
    const state = f.state ?? "active";
    const dead = state === "dead";
    return [
      f.code,
      String(f.sourceId ?? i + 1),
      DISCOVERED,
      "2026-06-04T08:26:33Z",
      "",
      "",
      state,
      dead ? (f.deadReason ?? "manual") : "",
      dead ? DISCOVERED : "",
    ].join(",");
  });
  writeFileSync(join(dir, "gift_codes.csv"), `${[CODE_HEADER, ...codes].join("\n")}\n`);

  const ledger = (spec.ledger ?? []).map((r) =>
    [
      r.fid,
      r.code,
      r.status,
      r.errCode === undefined ? "" : String(r.errCode),
      r.msg ?? "",
      String(r.attempts ?? 1),
      "2026-08-17T23:47:06Z",
    ].join(","),
  );
  writeFileSync(
    join(dir, "redemptions.csv"),
    `${[REDEMPTION_HEADER, ...ledger].join("\n")}\n${spec.ledgerRaw ?? ""}`,
  );

  return {
    dir,
    load: () => Store.load(dir),
    read: (file) => readFileSync(join(dir, file), "utf8"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
