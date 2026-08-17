import { z } from "zod";
import { sign } from "./sign.js";

/**
 * Redemption API. Verified 2026-08-17 (CLAUDE.md) — do not re-derive.
 *
 * The headers are load-bearing:
 *   Origin/Referer are the SITE (ks-giftcode), not this API host (kingshot-giftcode).
 *   Omitting User-Agent returns Akamai/Symfony HTML instead of JSON.
 */
export const REDEEM_URL = "https://kingshot-giftcode.centurygame.com/api/gift_code";
const SITE_ORIGIN = "https://ks-giftcode.centurygame.com";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type RedeemRequest = { fid: string; kid: number; cdk: string };

export type RedeemResult = {
  errCode: number;
  msg: string;
  /** x-ratelimit-remaining, or null if the header was absent/unparseable. */
  rateLimitRemaining: number | null;
};

const ResponseSchema = z.looseObject({
  err_code: z.number().int(),
  msg: z.string().default(""),
});

/**
 * The signed form body. `time` is unix SECONDS — milliseconds comes back as
 * err_code 0 "time Expired", which halts the run.
 */
export function buildPayload(
  req: RedeemRequest,
  salt: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const fields = {
    cdk: req.cdk,
    fid: req.fid,
    kid: String(req.kid),
    time: String(nowSeconds),
  };
  return { ...fields, sign: sign(fields, salt) };
}

export async function postRedemption(
  req: RedeemRequest,
  salt: string,
  url: string = REDEEM_URL,
): Promise<RedeemResult> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: SITE_ORIGIN,
      referer: `${SITE_ORIGIN}/`,
      accept: "application/json, text/plain, */*",
      "user-agent": USER_AGENT,
    },
    body: new URLSearchParams(buildPayload(req, salt)),
  });

  const header = res.headers.get("x-ratelimit-remaining");
  const remaining = header === null ? Number.NaN : Number.parseInt(header, 10);

  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(
      `redemption API returned non-JSON (HTTP ${res.status}) — check the User-Agent header: ${text.slice(0, 200)}`,
    );
  }

  const parsed = ResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`redemption API response shape changed:\n${z.prettifyError(parsed.error)}`);
  }

  return {
    errCode: parsed.data.err_code,
    msg: parsed.data.msg,
    rateLimitRemaining: Number.isNaN(remaining) ? null : remaining,
  };
}
