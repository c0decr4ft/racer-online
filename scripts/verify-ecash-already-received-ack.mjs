/**
 * Guard: when Lightning/paste already wrote `receivedIds` for a paymentHash
 * (paidAt may still be 0), `/api/ecash/pay` must not HTTP 200 ACK a body that
 * still carries unspent Cashu proofs. Wallets treat 200 as final and drop
 * those secrets with no mint swap.
 *
 * Distinct from the paidAt short-circuit (PR169): this path enters
 * receivePayload and used to return [] on alreadyReceived.
 *
 * Run: node scripts/verify-ecash-already-received-ack.mjs
 */
import {
  planPaidSeatEcashResponse,
  payloadHasCashuBody,
  alreadyPaidBuyInError,
  isAlreadyPaidBuyInError,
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
  const err = alreadyPaidBuyInError();
  assert(isAlreadyPaidBuyInError(err), "typed already-paid error");
  assert(isAlreadyPaidBuyInError(new Error("buy-in already paid")), "message fallback");
  assert(!isAlreadyPaidBuyInError(new Error("underpaid")), "other errors stay out");
}

{
  const pay = readFileSync(new URL("../server/payments.mjs", import.meta.url), "utf8");
  assert(pay.includes("assertIdempotentAlreadyReceived"), "payments gates alreadyReceived");
  assert(pay.includes("cashuArePostedProofsSpent"), "payments defines spend probe");
  assert(pay.includes("arePostedProofsSpent"), "payments exports spend probe");
  assert(pay.includes("checkProofsStates"), "spend probe uses NUT-07");
  // Must not unconditionally succeed on alreadyReceived (the dual-pay burn).
  assert(
    !/if \(alreadyReceived\(paymentHash, potId\)\) \{\s*console\.log\(`\[cashu\] buy-in \$\{paymentHash\} already in pot — idempotent replay`\);\s*return \[\];/.test(
      pay,
    ),
    "alreadyReceived must not unconditional return []",
  );
}

{
  const src = readFileSync(new URL("../server/index.mjs", import.meta.url), "utf8");
  assert(src.includes("isAlreadyPaidBuyInError"), "index handles ALREADY_PAID");
  assert(src.includes("planPaidSeatEcashResponse"), "index wires planPaidSeatEcashResponse");
  assert(src.includes("payloadHasCashuBody"), "index wires payloadHasCashuBody");
  assert(src.includes("arePostedProofsSpent"), "index probes spent proofs on catch");
  assert(src.includes("buy-in already paid"), "index returns already-paid error");
  // Catch must not unconditional 200 on alreadyReceived.
  assert(
    !/if \(found\?\.room && buyIn && payments\.alreadyReceived\?\.\(buyIn\.paymentHash, found\.room\.potId\)\) \{\s*markBuyInPaid\(found\.room, found\.clientId, found\.room\.buyInSats\);\s*res\.writeHead\(200/.test(
      src,
    ),
    "alreadyReceived catch must not unconditional HTTP 200",
  );
}

console.log("verify-ecash-already-received-ack: ok");
