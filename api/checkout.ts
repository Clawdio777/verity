/**
 * /api/checkout: card purchases are PAUSED (24/12/2026). Every method and input gets the same reply: no key is made
 * and no Stripe session is opened. Existing keys and credits keep working (api/_credits.ts), the Stripe webhook still
 * credits a checkout opened before the pause, and x402 payment is unchanged.
 */
import type { VercelRequest, VercelResponse } from "@vercel/node";

export const CARD_PAUSED_BODY = {
  status: "unavailable",
  charged: false,
  error: "Card payments are paused. Nothing was charged. Existing API keys and credits still work. You can pay per call in USDC on Base with x402.",
} as const;

export default function handler(_req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  return res.status(503).json(CARD_PAUSED_BODY);
}
