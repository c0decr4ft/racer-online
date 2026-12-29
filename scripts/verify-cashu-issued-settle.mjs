/**
 * Regression: Lightning buy-in settle must not abandon ISSUED mint quotes when
 * we still hold the prepared blinds from the first mint attempt.
 *
 * Before the fix, cashuSettleIfPaid only continued on state === "PAID". After
 * mintProofsBolt11 the mint marks the quote ISSUED; a lost mint HTTP response
 * left later polls returning null forever (unseeded wallet → no NUT-09
 * batchRestore), stranding the Lightning sats and blocking Event start.
 *
 * Run: node scripts/verify-cashu-issued-settle.mjs
 */
import { __quoteCanRedeemForTests } from "../server/payments.mjs";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

assert(__quoteCanRedeemForTests("UNPAID", false) === false, "UNPAID waits");
assert(__quoteCanRedeemForTests("UNPAID", true) === false, "UNPAID ignores prepared");
assert(__quoteCanRedeemForTests("PAID", false) === true, "PAID first attempt redeemable");
assert(__quoteCanRedeemForTests("PAID", true) === true, "PAID retry redeemable");
assert(
  __quoteCanRedeemForTests("ISSUED", false) === false,
  "ISSUED without blinds is unrecoverable (do not spin forever pretending)",
);
assert(
  __quoteCanRedeemForTests("ISSUED", true) === true,
  "ISSUED with prepared blinds must still redeem (lost mint response)",
);
assert(__quoteCanRedeemForTests("issued", true) === false, "gate expects uppercased state");

console.log("verify-cashu-issued-settle: ok");
