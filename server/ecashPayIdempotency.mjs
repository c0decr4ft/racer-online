/**
 * Event Mode `/api/ecash/pay` idempotency after the lobby seat is already paid.
 *
 * Wallets treat HTTP 200 as final and drop the posted Cashu secrets. That is
 * correct for a retry after *our* NUT-18 swap spent those proofs, but wrong
 * when Lightning or a pasted token already set `paidAt` and the body still
 * carries unspent proofs — ACK would burn the payer's second payment.
 */

/**
 * @param {{ hasCashuBody: boolean, proofsSpent: boolean }} args
 * @returns {{ status: 200 | 409, ack: boolean }}
 */
export function planPaidSeatEcashResponse({ hasCashuBody, proofsSpent }) {
  if (!hasCashuBody) return { status: 200, ack: true };
  if (proofsSpent) return { status: 200, ack: true };
  return { status: 409, ack: false };
}

/** True when the NUT-18 / token body carries redeemable Cashu material. */
export function payloadHasCashuBody(raw) {
  const payload = raw?.payload && typeof raw.payload === "object" ? raw.payload : raw;
  if (!payload || typeof payload !== "object") return false;
  if (typeof payload.token === "string" && payload.token.trim()) return true;
  if (Array.isArray(payload.proofs) && payload.proofs.length > 0) return true;
  if (payload.token && typeof payload.token === "object") {
    if (Array.isArray(payload.token.proofs) && payload.token.proofs.length > 0) return true;
  }
  return false;
}
