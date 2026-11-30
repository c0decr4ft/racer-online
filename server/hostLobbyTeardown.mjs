/**
 * Event Mode lobby host-leave refund helpers.
 *
 * Host leave refunds paid guests sequentially (mint I/O). A guest who was still
 * unpaid when their loop turn ran can land LN/Cashu during a later await, get
 * markBuyInPaid, then lose the seat when the room is force-closed — sats stuck
 * in cashu-pots/<uuid>.json with no refund. These helpers CAS each buy-in once
 * and let the host-leave drain re-scan after each await wave.
 */

/**
 * Sync claim to mint at most one refund for this buy-in.
 * @param {{ refundStarted?: boolean } | null | undefined} buyIn
 * @returns {boolean} true if this caller should perform the refund
 */
export function beginLobbyBuyInRefund(buyIn) {
  if (!buyIn || buyIn.refundStarted) return false;
  buyIn.refundStarted = true;
  return true;
}

/**
 * Paid lobby seats that have not started a refund yet.
 * @param {Iterable<{ id: string }>} clients
 * @param {Map<string, { paidAt?: number, netSats?: number, refundStarted?: boolean }>} buyIns
 * @param {number} buyInSats
 * @returns {{ client: { id: string }, buyIn: object }[]}
 */
export function listPendingLobbyRefunds(clients, buyIns, buyInSats) {
  /** @type {{ client: { id: string }, buyIn: object }[]} */
  const out = [];
  for (const client of clients) {
    const buyIn = buyIns?.get?.(client.id);
    if (!buyIn?.paidAt || buyIn.refundStarted) continue;
    const wanted = Math.max(0, Math.round(buyIn.netSats ?? buyInSats) || 0);
    if (wanted <= 0) continue;
    out.push({ client, buyIn });
  }
  return out;
}
