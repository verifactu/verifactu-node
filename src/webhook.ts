import { createHmac, timingSafeEqual } from "node:crypto";
import { SignatureError } from "./errors.js";

export interface VerifyOptions {
  /** Maximum clock difference in seconds. Default 300. */
  tolerance?: number;
  /** Current time in unix seconds. Default: now. */
  now?: number;
}

/**
 * Verifies a `Verifactu-Signature: t=<unix>,v1=<hex>` header over the raw body and
 * returns the parsed event. Throws SignatureError otherwise.
 */
export function verifyWebhook(
  body: string | Uint8Array,
  header: string,
  secret: string,
  options: VerifyOptions = {},
): any {
  if (typeof secret !== "string" || secret === "") {
    throw new SignatureError("missing webhook secret");
  }
  const tolerance = options.tolerance ?? 300;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  let t = "";
  const sigs: string[] = [];
  for (const part of String(header ?? "").split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") sigs.push(v);
  }
  if (!/^\d+$/.test(t) || sigs.length === 0) {
    throw new SignatureError("malformed signature header");
  }
  const raw = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  const expected = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${t}.`, "utf8"), raw]))
    .digest();
  const ok = sigs
    .map((s) => /^[0-9a-fA-F]{64}$/.test(s) && timingSafeEqual(Buffer.from(s, "hex"), expected))
    .reduce((a, b) => a || b, false);
  if (!ok) throw new SignatureError("signature mismatch");
  if (Math.abs(now - Number(t)) > tolerance) {
    throw new SignatureError("timestamp outside the tolerance");
  }
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch (e) {
    throw new SignatureError("body is not valid JSON", { cause: e });
  }
}
