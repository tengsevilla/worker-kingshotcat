# worker-kingshotcat

Kingshot gift-code auto-redeemer. Discovers gift codes from the public feed and redeems
them across the player roster.

Not an Express app and not a server — it runs, does work, and exits. It runs on a Windows
laptop under Task Scheduler, and keeps its state in three CSV files you open in Excel.

## Boundaries

The worker talks to the discovery feed and the Century Games redemption API. It has no
database and no API of its own. All state lives in `data/`.

## The three CSVs

`data/` is the whole database. Timestamps are ISO-8601 UTC, second resolution, `Z`
suffix; an empty field means null.

| File | Rows | Written by the worker? |
|---|---|---|
| `players.csv` | the roster | **No — yours to edit** |
| `gift_codes.csv` | every code ever seen, and its state | Yes, rewritten each run |
| `redemptions.csv` | one row per (player, code) attempted | Yes, appended and compacted |

### `players.csv` — `fid,kid,nickname,town_center`

The one file intended for editing. The worker only ever reads it, so you can keep it open
in Excel while a run happens and your edits will not be clobbered. Add a player by adding
a row; remove one by deleting a row.

There is deliberately no `state` column. A player the API rejects with `40001` /
`40020` / `40009` is flagged by *deriving* it from `redemptions.csv` — one such row
anywhere takes that `fid` out of the work list entirely, for every code. To un-flag a
player after fixing their `fid`, delete their rows from `redemptions.csv`.

### `gift_codes.csv` — `code,source_id,discovered_at,source_created_at,expires_at,last_seen_at,state,dead_reason,dead_at`

`state` is `active` or `dead`. `dead_reason` is `manual` for seeded history, or
`expired` / `not_found` / `claim_limit` / `code_error` for a verdict the game API actually
returned.

### `redemptions.csv` — `fid,code,status,err_code,msg,attempts,last_attempt_at`

The progress ledger. See *How progress is tracked* below.

## ⚠ Saving these from Excel

**Opening them in Excel is fine. Saving `gift_codes.csv` or `redemptions.csv` from Excel
is not.** Excel silently rewrites data on save:

- **All-digit codes become numbers.** A code like `888888` is saved back as a number, and
  a long one can come back in scientific notation or with digits dropped. `fid` values
  are at risk the same way.
- **Timestamps get reformatted** to whatever your locale's date format is —
  `2026-08-17T15:44:44Z` becomes `8/17/2026 15:44`, which will not load.
- **Leading zeros are stripped.**

Codes are **case-sensitive and byte-exact**. `Kingshot888` and `KINGSHOT888` are two
different codes and the API treats them as such — anything that changes the bytes of a
code makes it fail.

Edit `players.csv`. For the other two, look but do not save. If you must fix something in
them, use a plain text editor (Notepad, VS Code), not Excel.

If a CSV is open in a program that locks it, the worker stops before sending anything and
tells you which file to close. Nothing is lost.

## Safety

This sends real redemptions on behalf of real players against an IP budget of 30 requests
per rolling ~60s window (measured 2026-08-19). The defaults reflect that:

- **Dry run is the default.** `npm start` sends no POSTs — it resolves the work list,
  logs the signed payloads it *would* send, and exits. `--live` is the only way to send.
- **Hard request cap**, `MAX_REQUESTS_PER_RUN` (default 10, max 500; `.env` sets 130),
  per-run override `--max-requests`. This is a per-run *work* budget, not a rate limit.
- **Paces off `x-ratelimit-remaining`** read from every response. At the floor of 2 the
  run **pauses ~65s for the window to reset and then continues**, confirming recovery
  from the next response rather than trusting the clock. `REQUEST_DELAY_MS=2100` keeps
  throughput at ~28/minute so the pause is the exception. A run gives up only after 10
  waits with no recovery — the 117-player roster takes roughly four windows.
- **Any `err_code: 0` halts the run immediately** and writes no redemption row. Zero is
  the systemic-failure bucket (rotated salt, clock skew), not a success and not a verdict
  on the pair being attempted. The run exits non-zero.

```bash
npm start                                          # dry run
npm start -- --live --only-fid=23161380 --max-requests=1
```

Note that `run-worker.cmd` runs `--live` across the **whole roster**, capped only by
`MAX_REQUESTS_PER_RUN`. It is not a dry run.

## Setup

```bash
npm install
cp .env.example .env      # then fill in GIFTCODE_SALT — the worker refuses to boot otherwise
npm run build
```

## Task Scheduler

`run-worker.cmd` is the entry point — point the scheduled task at it, not at `node`. It
`cd`s to its own directory first, so the *Start in* field does not matter.

1. Task Scheduler → **Create Task** (not Basic Task).
2. **General**: *Run only when user is logged on* — the console window is the UI.
3. **Triggers**: daily, or every few hours. The worker is idempotent; extra runs cost
   nothing once the roster is done for a code.
4. **Actions**: *Start a program* → browse to `run-worker.cmd`.
5. **Settings**: tick *Do not start a new instance* under "If the task is already running".

Each run appends to `logs/worker.log` (UTF-8) and prints the same output to the console,
which stays open for 120 seconds so you can read the summary. The task's *Last Run Result*
is the worker's exit code: `0` clean, `1` halted or a locked file.

## Scripts

| Script | Purpose |
|---|---|
| `npm start` | Dry run |
| `npm run build` | `tsc` → `dist/` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest — temp-directory CSV fixtures, never touches `data/` |

## How progress is tracked

`UNIQUE(player_id, code_id)` used to be the whole mechanism. CSV has no unique index, so
two rules stand in for it:

1. **`redemptions.csv` is appended on every attempt**, flushed before the next request
   goes out. A crash keeps everything already done.
2. **Last row wins on `(fid, code)` at load.** That reconstructs the same "one terminal
   row per pair" semantics. At the end of a run the deduped set is written to a temp file
   and renamed over the target — rename is atomic, so a crash leaves the previous
   complete file rather than a half-written one.

A row is terminal unless it is `pending` with `attempts` below 5. Redemption is
idempotent: a replayed attempt returns `40008`, so a lost or duplicated attempt costs one
wasted request. Design around re-running, not around perfect bookkeeping.

A trailing line cut off mid-write is discarded at load rather than throwing.

## Resurrection rule

The discovery feed only ever lists live codes. A `dead` code the feed lists again is
revived **only** when its `dead_reason` is `manual` (i.e. seeded history). A code killed
by a real verdict from the game API — `expired`, `not_found`, `claim_limit`, `code_error`
— is never resurrected.

## Canonical references

`CLAUDE.md` in the parent workspace holds the verified API facts and the `err_code` state
machine. Do not re-derive them from this code.
