import "dotenv/config";
import { z } from "zod";

const EnvSchema = z.object({
  DATABASE_HOST: z.string().min(1),
  DATABASE_PORT: z.coerce.number().int().positive().max(65535),
  DATABASE_USER: z.string().min(1),
  DATABASE_PASSWORD: z.string().min(1),
  DATABASE_NAME: z.string().min(1),
  GIFTCODE_SALT: z.string().min(1),

  // Hard cap on redemption POSTs per run. Defaults low on purpose: the roster
  // is 117 players and the published rate limit is 30, so a bug must not be
  // able to turn one run into 117 requests. --max-requests overrides it.
  MAX_REQUESTS_PER_RUN: z.coerce.number().int().positive().max(30).default(10),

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
