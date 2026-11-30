/**
 * Regression: Event lobby host leave must refund buys that land during refund awaits.
 *
 * Unpaid guest G earlier in the clients map is skipped; paid guest A is refunded
 * (await). During that await G's pay lands. Without a teardown drain, G is
 * force-closed with sats in the pot and no buyInRefund.
 *
 * Run: node scripts/verify-host-leave-late-pay.mjs
 */
import {
  beginLobbyBuyInRefund,
  listPendingLobbyRefunds,
} from "../server/hostLobbyTeardown.mjs";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// CAS: only one refund starter wins.
{
  const buyIn = { paidAt: 1, netSats: 50 };
  assert(beginLobbyBuyInRefund(buyIn) === true, "first begin wins");
  assert(beginLobbyBuyInRefund(buyIn) === false, "second begin blocked");
  assert(buyIn.refundStarted === true, "refundStarted sticky");
}

// Pending list skips unpaid + already-started.
{
  const clients = [{ id: "g" }, { id: "a" }];
  const buyIns = new Map([
    ["g", { paidAt: 0, netSats: 0 }],
    ["a", { paidAt: Date.now(), netSats: 100 }],
  ]);
  const pending = listPendingLobbyRefunds(clients, buyIns, 100);
  assert(pending.length === 1 && pending[0].client.id === "a", "only paid A pending");
}

// Simulate host-leave drain: G unpaid on first pass, pays during A's refund await.
{
  const clients = [{ id: "g" }, { id: "a" }];
  const buyIns = new Map([
    ["g", { paidAt: 0, netSats: 0 }],
    ["a", { paidAt: Date.now(), netSats: 100 }],
  ]);
  const refunded = [];

  async function drain() {
    for (let wave = 0; wave < 4; wave++) {
      const batch = listPendingLobbyRefunds(clients, buyIns, 100);
      if (!batch.length) break;
      for (const { client, buyIn } of batch) {
        if (!beginLobbyBuyInRefund(buyIn)) continue;
        // Mid-await: G's Lightning/Cashu lands (only on first wave while refunding A).
        if (client.id === "a" && wave === 0) {
          const g = buyIns.get("g");
          g.paidAt = Date.now();
          g.netSats = 100;
        }
        refunded.push(client.id);
      }
    }
  }

  await drain();
  assert(refunded.includes("a"), "A refunded");
  assert(refunded.includes("g"), "late-paid G refunded on later wave");
  assert(refunded.length === 2, `expected 2 refunds, got ${refunded.join(",")}`);
}

console.log("verify-host-leave-late-pay: ok");
