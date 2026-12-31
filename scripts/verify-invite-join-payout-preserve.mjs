#!/usr/bin/env node
/**
 * Regression: lobby-invite JOIN after Event claim must not strand the Cashu payout.
 *
 * Bug: onPayoutResult painted the bearer token only into #event-payout-token.
 * After finish, isInRace() is false so the invite banner can show over #finish.
 * JOIN → joinFromInvite left #finish visible; the next host startRace hid it
 * with no localStorage/clipboard backup. Server claimPot then returns
 * "already claimed" / "pot already claimed" — sats gone.
 *
 * Fix (src/game.ts):
 * - persistEventPayoutToken / preserveDisplayedEventPayout
 * - persist on onPayoutResult + COPY
 * - preserve on joinFromInvite, startRace (before hide), goHome, setupEventCheckout, claimEventPot
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(root, "src/game.ts"), "utf8");

function must(ok, msg) {
  if (!ok) {
    console.error("FAIL:", msg);
    process.exit(1);
  }
}

must(
  /const EVENT_PAYOUT_STORAGE_KEY = "racer-last-event-payout-v1"/.test(src),
  "EVENT_PAYOUT_STORAGE_KEY must be defined",
);
must(/persistEventPayoutToken\(/.test(src), "persistEventPayoutToken helper missing");
must(/preserveDisplayedEventPayout\(/.test(src), "preserveDisplayedEventPayout helper missing");

must(
  /joinFromInvite\([\s\S]*?preserveDisplayedEventPayout\(\{\s*announce:\s*true\s*\}\)/.test(src),
  "joinFromInvite must preserve payout under user gesture before leaving",
);

must(
  /preserveDisplayedEventPayout\(\);\s*this\.el\.finish\.classList\.add\("hidden"\)/.test(src),
  "startRace must preserve payout before hiding #finish",
);

must(
  /private goHome\(\) \{\s*\/\/ HOME hides #finish[\s\S]*?preserveDisplayedEventPayout\(/.test(src),
  "goHome must preserve payout before hiding #finish",
);

must(
  /private onPayoutResult\([\s\S]*?persistEventPayoutToken\(token\)/.test(src),
  "onPayoutResult must persist token as soon as it arrives",
);

must(
  /private setupEventCheckout\([\s\S]*?preserveDisplayedEventPayout\(\)/.test(src),
  "setupEventCheckout must preserve before clearing the input",
);

must(
  /private claimEventPot\(\) \{[\s\S]*?preserveDisplayedEventPayout\(\)/.test(src),
  "claimEventPot must preserve before clearing a prior token",
);

must(
  /event-token-copy[\s\S]*?persistEventPayoutToken\(token\)/.test(src),
  "COPY TOKEN must also write localStorage backup",
);

/** Simulate the dangerous sequence: claim → invite JOIN → host startRace. */
function simulateInviteJoinWipe() {
  let finishHidden = false;
  let domToken = "";
  let storage = "";
  let clipboard = "";

  function persist(token) {
    const cleaned = String(token || "").trim();
    if (!cleaned) return;
    storage = cleaned;
  }
  function preserve(announce) {
    const token = String(domToken || "").trim();
    if (!token) return false;
    persist(token);
    if (announce) clipboard = token;
    else if (!clipboard) clipboard = token; // best-effort
    return true;
  }

  // onPayoutResult
  domToken = "cashuAtob1";
  persist(domToken);
  must(storage === "cashuAtob1", "claim must seed storage");

  // joinFromInvite (user gesture)
  preserve(true);
  must(clipboard === "cashuAtob1", "JOIN must copy under user gesture");
  // finish still visible after JOIN (historical behavior)
  finishHidden = false;

  // startRace on new host start
  preserve(false);
  finishHidden = true;
  domToken = ""; // UI gone from player's perspective

  must(finishHidden === true, "finish hidden after start");
  must(storage === "cashuAtob1", "storage must survive startRace hide");
  must(clipboard === "cashuAtob1", "clipboard must still hold token after start");
}

simulateInviteJoinWipe();
console.log("ok — invite JOIN payout preserve");
