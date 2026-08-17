import { createHash } from "node:crypto";

/**
 * Build the canonical query string the Century Games API signs over:
 * sort keys alphabetically, encodeURIComponent each value, join `k=v&k=v`.
 */
export function canonical(payload: Record<string, string | number>): string {
  return Object.keys(payload)
    .sort()
    .map((k) => `${k}=${encodeURIComponent(String(payload[k]))}`)
    .join("&");
}

/**
 * `sign` field for POST https://kingshot-giftcode.centurygame.com/api/gift_code
 * — MD5 of the canonical query string with the salt appended, hex digest.
 *
 * MD5 comes from node:crypto, which is why this worker cannot run on an edge
 * runtime. The salt is never hardcoded — pass env.GIFTCODE_SALT.
 */
export function sign(payload: Record<string, string | number>, salt: string): string {
  return createHash("md5").update(canonical(payload) + salt).digest("hex");
}
