import "dotenv/config";
import { z } from "zod";

const EnvSchema = z.object({
  GIFTCODE_SALT: z.string().min(1),

  // Directory holding players.csv, gift_codes.csv and redemptions.csv.
  // Relative paths resolve against the process cwd; run-worker.cmd cds to the
  // project root first, so the default is correct under Task Scheduler.
  DATA_DIR: z.string().min(1).default("./data"),

  // Hard cap on redemption POSTs per run — a per-run WORK budget, not a rate
  // limit. The 30-request IP window is enforced separately by the loop, which
  // waits the window out and continues (see RATE_LIMIT_FLOOR in loop.ts), so a
  // run may legitimately span several windows. The ceiling is only here to stop
  // a bug turning one run into thousands of requests. --max-requests overrides
  // it. The default stays low; .env sets the roster-covering value.
  MAX_REQUESTS_PER_RUN: z.coerce.number().int().positive().max(500).default(10),

  // Pacing between requests. Two back-to-back calls for one fid return 40004.
  REQUEST_DELAY_MS: z.coerce.number().int().nonnegative().max(60_000).default(1_000),
});

const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  const fields = z.flattenError(parsed.error).fieldErrors;
  console.error("Refusing to boot — invalid environment:");
  for (const [key, errors] of Object.entries(fields)) {
    console.error(`  ${key}: ${errors?.join(", ")}`);
  }
  process.exit(1);
}

export const env = parsed.data;
