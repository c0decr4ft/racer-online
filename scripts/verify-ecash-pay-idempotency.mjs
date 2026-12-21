/**
 * Guard: after an Event lobby seat is paid, `/api/ecash/pay` must not HTTP 200
 * ACK a body that still carries unspent Cashu proofs (dual Lightning/paste +
 * NUT-18). Wallets treat 200 as final and drop those secrets with no mint swap.
 *
 * Run: node scripts/verify-ecash-pay-idempotency.mjs
 */
import {
  planPaidSeatEcashResponse,
  payloadHasCashuBody,
} from "../server/ecashPayIdempotency.mjs";
import { readFileSync } from "node:fs";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

{
  assert(planPaidSeatEcashResponse({ hasCashuBody: false, proofsSpent: false }).status === 200, "empty → 200");
  assert(planPaidSeatEcashResponse({ hasCashuBody: false, proofsSpent: true }).ack === true, "empty spent → ack");
  assert(planPaidSeatEcashResponse({ hasCashuBody: true, proofsSpent: true }).status === 200, "spent retry → 200");
  assert(planPaidSeatEcashResponse({ hasCashuBody: true, proofsSpent: false }).status === 409, "unspent dual-pay → 409");
  assert(planPaidSeatEcashResponse({ hasCashuBody: true, proofsSpent: false }).ack === false, "unspent not ack");
}

{
  assert(payloadHasCashuBody({}) === false, "empty object");
  assert(payloadHasCashuBody({ id: "abc" }) === false, "id only");
  assert(payloadHasCashuBody({ proofs: [] }) === false, "empty proofs");
  assert(payloadHasCashuBody({ proofs: [{ amount: 1 }] }) === true, "proofs array");
  assert(payloadHasCashuBody({ token: "cashuA..." }) === true, "token string");
  assert(payloadHasCashuBody({ token: { proofs: [{ amount: 1 }] } }) === true, "token.proofs");
  assert(payloadHasCashuBody({ payload: { proofs: [{ amount: 1 }] } }) === true, "wrapped payload");
  assert(payloadHasCashuBody({ payload: { id: "x" } }) === false, "wrapped id only");
}

{
  const src = readFileSync(new URL("../server/index.mjs", import.meta.url), "utf8");
  assert(src.includes("planPaidSeatEcashResponse"), "index wires planPaidSeatEcashResponse");
  assert(src.includes("payloadHasCashuBody"), "index wires payloadHasCashuBody");
  assert(src.includes("arePostedProofsSpent"), "index probes spent proofs");
  assert(src.includes("buy-in already paid"), "index returns already-paid error");
  // Must not unconditionally ACK paid seats (the dual-pay burn).
  assert(
    !/if \(buyIn\.paidAt\) \{\s*res\.writeHead\(200/.test(src),
    "paidAt must not unconditional HTTP 200",
  );
}

{
  const pay = readFileSync(new URL("../server/payments.mjs", import.meta.url), "utf8");
  assert(pay.includes("cashuArePostedProofsSpent"), "payments defines spend probe");
  assert(pay.includes("arePostedProofsSpent"), "payments exports spend probe");
  assert(pay.includes("checkProofsStates"), "spend probe uses NUT-07");
}

console.log("verify-ecash-pay-idempotency: ok");
