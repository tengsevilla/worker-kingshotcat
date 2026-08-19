import { fetchFeed } from "./feed.js";
import { env } from "./lib/env.js";
import { CsvLockedError, Store } from "./lib/store.js";
import { runRedemptions, selectWork, type LoopSummary } from "./loop.js";
import { pollFeed } from "./poller.js";
import { buildPayload, postRedemption } from "./redeem.js";

type Cli = {
  /** Send real POSTs. Absent = dry run. */
  live: boolean;
  maxRequests: number;
  delayMs: number;
  onlyFid: string | null;
};

const USAGE = `
kingshotcat worker - poll the discovery feed, then redeem outstanding codes.

  (no flags)          DRY RUN: poll the feed, resolve the work list, print the
                      signed payloads that WOULD be sent, and exit. No POSTs.
  --live              actually send redemption POSTs
  --max-requests=N    hard cap on POSTs this run (default ${env.MAX_REQUESTS_PER_RUN})
  --delay-ms=N        pacing between POSTs (default ${env.REQUEST_DELAY_MS})
  --only-fid=N        restrict the run to one player id
`;

function parseArgs(argv: readonly string[]): Cli {
  const cli: Cli = {
    live: false,
    maxRequests: env.MAX_REQUESTS_PER_RUN,
    delayMs: env.REQUEST_DELAY_MS,
    onlyFid: null,
  };

  for (const arg of argv) {
    const [flag, value] = arg.split("=", 2) as [string, string | undefined];
    switch (flag) {
      case "--live":
        cli.live = true;
        break;
      case "--max-requests":
        cli.maxRequests = Number(value);
        break;
      case "--delay-ms":
        cli.delayMs = Number(value);
        break;
      case "--only-fid":
        cli.onlyFid = value ?? null;
        break;
      case "--help":
        console.log(USAGE);
        process.exit(0); // returns never — no fallthrough
      default:
        throw new Error(`unknown flag ${arg}\n${USAGE}`);
    }
  }

  if (!Number.isInteger(cli.maxRequests) || cli.maxRequests < 1) {
    throw new Error(`--max-requests must be a positive integer, got ${cli.maxRequests}`);
  }
  if (!Number.isInteger(cli.delayMs) || cli.delayMs < 0) {
    throw new Error(`--delay-ms must be a non-negative integer, got ${cli.delayMs}`);
  }
  if (cli.onlyFid !== null && !/^\d+$/.test(cli.onlyFid)) {
    throw new Error(`--only-fid must be numeric, got ${cli.onlyFid}`);
  }
  return cli;
}

/**
 * Everything a live run would send, printed and not sent. Same work list, same
 * cap, same signed payloads — the only difference is the fetch call.
 */
function dryRun(store: Store, cli: Cli): void {
  const all = selectWork(store);
  const work = cli.onlyFid === null ? all : all.filter((u) => u.fid === cli.onlyFid);

  console.log(`work units: ${work.length}${cli.onlyFid ? ` (filtered to fid ${cli.onlyFid})` : ""}`);
  for (const unit of work.slice(0, cli.maxRequests)) {
    const payload = buildPayload({ fid: unit.fid, kid: unit.kid, cdk: unit.code }, env.GIFTCODE_SALT);
    console.log(`  WOULD POST ${new URLSearchParams(payload).toString()}`);
  }
  const withheld = Math.max(0, work.length - cli.maxRequests);
  if (withheld > 0) console.log(`  ...and ${withheld} more withheld by --max-requests=${cli.maxRequests}`);
}

/** Why the loop stopped. Exactly one of these is true for any finished run. */
function stopReason(s: LoopSummary): string {
  if (s.halted !== null) return "HALT - systemic failure, see below";
  if (s.rateLimitStop) return `gave up waiting - the IP budget never recovered after ${s.rateLimitWaits} wait(s)`;
  if (s.capReached) return `request cap reached (--max-requests)`;
  return "work exhausted - nothing left to attempt";
}

/**
 * The end-of-run summary. This is the whole UI: a console window under Task
 * Scheduler and a line in logs/worker.log. It has to answer "did it work, what
 * did it do, and why did it stop" without anyone opening a CSV.
 */
function report(s: LoopSummary): void {
  const outcomes = Object.entries(s.byOutcome).filter(([, n]) => n > 0);
  const skipped = Object.entries(s.skipped).filter(([, n]) => n > 0);

  // ASCII only, deliberately. This goes through a PowerShell pipe into a
  // console window whose codepage is not UTF-8; box-drawing characters and
  // em-dashes come out as mojibake in logs\worker.log.
  console.log("");
  console.log("---- run summary ------------------------------------");
  console.log(`  requests used   ${s.attempted} of ${s.workUnits} outstanding pair(s)`);
  console.log(`  outcomes        ${outcomes.length === 0 ? "none" : outcomes.map(([k, n]) => `${k}=${n}`).join("  ")}`);
  console.log(`  skipped         ${skipped.length === 0 ? "none" : skipped.map(([k, n]) => `${k}=${n}`).join("  ")}`);
  if (s.rateLimitWaits > 0) console.log(`  window waits    ${s.rateLimitWaits} (paused for the IP budget to reset)`);
  console.log(`  stopped because ${stopReason(s)}`);
  console.log("-----------------------------------------------------");
}

async function main(): Promise<number> {
  const cli = parseArgs(process.argv.slice(2));
  console.log(cli.live ? "MODE: LIVE - real redemptions will be sent" : "MODE: DRY RUN - no POSTs will be sent");

  const store = Store.load(env.DATA_DIR);
  // Check for the Excel lock BEFORE spending a single request on work we would
  // then be unable to record.
  store.assertWritable();
  console.log(`data: ${env.DATA_DIR} - ${store.players.length} players, ${store.codes.size} codes`);

  const poll = pollFeed(store, await fetchFeed());
  console.log(`feed: seen=${poll.seen} inserted=${poll.inserted} resurrected=${poll.resurrected}`);

  if (!cli.live) {
    dryRun(store, cli);
    store.save();
    return 0;
  }

  const summary = await runRedemptions(store, (req) => postRedemption(req, env.GIFTCODE_SALT), {
    maxRequests: cli.maxRequests,
    delayMs: cli.delayMs,
    onlyFid: cli.onlyFid,
  });
  // Compact even on halt: the appended rows are real work and the poller's
  // last_seen_at bumps are real discoveries.
  store.save();
  report(summary);

  if (summary.halted !== null) {
    const { unit, entry, result } = summary.halted;
    console.error("!!! RUN HALTED - a human needs to look at this.");
    console.error(`!!! err_code ${result.errCode} msg=${JSON.stringify(result.msg)}`);
    console.error(`!!! ${entry.meaning}`);
    console.error(`!!! on fid ${unit.fid} / code ${unit.code}. No redemption row was written.`);
    return 1;
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (err) {
  if (err instanceof CsvLockedError) {
    console.error(`!!! ${err.message}`);
  } else {
    console.error(err instanceof Error ? err.message : err);
  }
  process.exitCode = 1;
}
