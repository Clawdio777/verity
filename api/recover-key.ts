/**
 * /api/recover-key: disabled. One fixed response for every method and input: no lookup, no charge, nothing logged.
 * Existing keys and credits are unchanged and keep working.
 */
import type { VercelRequest, VercelResponse } from "@vercel/node";

export const RECOVERY_DISABLED_BODY = {
  status: "unavailable",
  error: "Key recovery is temporarily unavailable. Your API key and credits are unchanged.",
} as const;

export default function handler(_req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  return res.status(503).json(RECOVERY_DISABLED_BODY);
}
