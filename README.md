# worker-kingshotcat

Railway cron worker for the **kingshotcat** Kingshot gift-code auto-redeemer. Discovers
gift codes and redeems them across the player roster.

Not an Express app — no HTTP server, no routes. It runs, does work, and exits.

## Boundaries

The worker talks to **MySQL directly** and to the Century Games redemption API. It never
calls [api-kingshotcat](https://github.com/tengsevilla/api-kingshotcat), and no endpoint
there can trigger a run.

## Safety

This sends real redemptions on behalf of real players against a published rate limit of
30 requests per window. The defaults reflect that:

- **Dry run is the default.** `npm start` sends no POSTs — it resolves the work list,
  logs the signed payloads it *would* send, and exits. `--live` is the only way to send.
- **Hard request cap**, `MAX_REQUESTS_PER_RUN` (default 10, max 30), per-run override
  `--max-requests`.
- **Paces off `x-ratelimit-remaining`** read from every response, and stops the run at a
  floor of 2 rather than guessing — the rate-limit *window* has never been measured.
- **Any `err_code: 0` halts the run immediately** and writes no redemption row. Zero is
  the systemic-failure bucket (rotated salt, clock skew), not a success and not a verdict
  on the pair being attempted.

```bash
npm start                                          # dry run
npm start -- --live --only-fid=23161380 --max-requests=1
```

## Setup

```bash
npm install
cp .env.example .env      # then fill it in — the worker refuses to boot otherwise
npm run build
```

Requires an existing, seeded database; it never creates or migrates tables.

## Scripts

| Script | Purpose |
|---|---|
| `npm start` | Dry run |
| `npm run build` | `tsc` → `dist/` |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest — builds `kingshotcat_test`, refuses any DB not named `*_test` |

## How progress is tracked

`UNIQUE(player_id, code_id)` on `redemptions` is the entire mechanism. The worker upserts
and skips terminal rows — no cursor, no run table, no exactly-once guarantee. Redemption
is idempotent: a replayed attempt returns `40008`, so a lost or duplicated attempt costs
one wasted request. Design around re-running, not around perfect bookkeeping.

## Resurrection rule

The discovery feed only ever lists live codes. A `dead` code the feed lists again is
revived **only** when its `dead_reason` is `manual` (i.e. seeded history). A code killed
by a real verdict from the game API — `expired`, `not_found`, `claim_limit`, `code_error`
— is never resurrected.

## Canonical references

`CLAUDE.md` (verified API facts, err_code state machine) and `db/schema.sql` (tables and
the canonical work query) live in the orchestrator workspace, not here.
