import { z } from "zod";

/**
 * Discovery feed. Verified 2026-08-17 (CLAUDE.md) — do not re-derive.
 *
 * It lists ONLY currently-live codes; there is no state/isActive field and all
 * query params are ignored. A dead code simply stops appearing. The feed is
 * discovery only — liveness is decided by the redemption API's err_code.
 */
export const FEED_URL = "https://kingshot.net/api/gift-codes";

const FeedCodeSchema = z.object({
  id: z.number().int().nonnegative(),
  code: z.string().min(1).max(32),
  /** ISO-8601 UTC with milliseconds. Nullable — null means never expires. */
  expiresAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

const FeedSchema = z.object({
  data: z.object({
    giftCodes: z.array(FeedCodeSchema),
  }),
});

export type FeedCode = z.infer<typeof FeedCodeSchema>;

/**
 * Fetch and validate the feed. A shape change throws rather than degrading:
 * CLAUDE.md's contract is verified, so a mismatch means reality moved and a
 * human needs to look — guessing would silently poll nothing.
 */
export async function fetchFeed(url: string = FEED_URL): Promise<FeedCode[]> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`discovery feed returned HTTP ${res.status}`);

  const parsed = FeedSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error(`discovery feed shape changed — refusing to guess:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data.data.giftCodes;
}
