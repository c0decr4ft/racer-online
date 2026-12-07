#!/usr/bin/env node
/**
 * Regression: successful Amber / NIP-46 QR login must drop `connectCancel`
 * WITHOUT invoking it.
 *
 * Bug: ensureAmberWait()'s wait.then left connectCancel armed after onLoginSuccess.
 * closeNostrModal → stopAmberWait then called cancel() → NostrConnectSigner.close()
 * on the live session.signer (isConnected=false while UI still signed in). The same
 * leftover also made ensureAmberWait() early-return after LOG OUT, so Remote signer /
 * SHOW QR never started a new listen (Amber re-login soft-lock until Cancel/collapse).
 *
 * Fix (src/nostr/ui.ts ensureAmberWait success path): connectCancel = null before
 * onLoginSuccess — detach without closing the live signer.
 *
 * Run: node scripts/verify-amber-connect-cancel-clear.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const uiSrc = readFileSync(join(ROOT, "src/nostr/ui.ts"), "utf8");

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function extractFunction(name) {
  const start = uiSrc.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`missing function ${name}`);
  const brace = uiSrc.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < uiSrc.length; i++) {
    const ch = uiSrc[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return uiSrc.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces for ${name}`);
}

const ensureBody = extractFunction("ensureAmberWait");
const waitThenIdx = ensureBody.search(/wait\s*\n?\s*\.then\s*\(/);
assert(waitThenIdx >= 0, "ensureAmberWait must have wait.then");
const thenBlock = ensureBody.slice(waitThenIdx, waitThenIdx + 700);

assert(
  /connectCancel\s*=\s*null/.test(thenBlock),
  "success path must null connectCancel so ensureAmberWait can restart after logout",
);
assert(
  /onLoginSuccess\s*\(/.test(thenBlock),
  "success path must still call onLoginSuccess",
);

// Must not invoke the cancel handle on success (that closes the live signer).
const beforeLogin = thenBlock.split(/onLoginSuccess/)[0] ?? "";
assert(
  !/connectCancel\?\.\(\)/.test(beforeLogin) && !/connectCancel\s*\(\)/.test(beforeLogin),
  "success path must not call connectCancel() before onLoginSuccess",
);
assert(
  !/stopAmberWait\s*\(/.test(beforeLogin),
  "success path must not stopAmberWait() (that invokes cancel → signer.close)",
);

/** Behavioral stand-in for the leftover-cancel soft-lock. */
function simulateAmberRelogin({ clearCancelOnSuccess }) {
  let connectCancel = null;
  let listensStarted = 0;
  let signerClosed = false;

  const ensureAmberWait = () => {
    if (connectCancel) return false;
    listensStarted += 1;
    const cancel = () => {
      signerClosed = true;
    };
    connectCancel = cancel;
    // Amber approves.
    if (clearCancelOnSuccess) connectCancel = null;
    // else: leftover cancel stays armed (bug)
    return true;
  };

  // First login.
  assert(ensureAmberWait() === true, "first listen starts");
  // LOG OUT (does not clear connectCancel on tip).
  // Second Amber attempt.
  const second = ensureAmberWait();
  return { listensStarted, second, signerClosed, connectCancelArmed: !!connectCancel };
}

const broken = simulateAmberRelogin({ clearCancelOnSuccess: false });
assert(broken.listensStarted === 1, "bug: second listen must not start");
assert(broken.second === false, "bug: ensureAmberWait early-returns");
assert(broken.connectCancelArmed, "bug: cancel handle still armed");

const fixed = simulateAmberRelogin({ clearCancelOnSuccess: true });
assert(fixed.listensStarted === 2, "fix: second listen starts after logout");
assert(fixed.second === true, "fix: ensureAmberWait runs again");
assert(!fixed.signerClosed, "fix: success must not invoke cancel/close");

console.log("verify-amber-connect-cancel-clear: ok");
