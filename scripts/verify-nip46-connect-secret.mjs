#!/usr/bin/env node
/**
 * Regression: nostrconnect:// must reject bare NIP-46 `{result:"ack"}`.
 *
 * Bug: applesauce-signers <7 pins the author of the first kind-24133 connect
 * reply that is either `ack` OR the URI secret. Public relays learn the client
 * ephemeral pubkey from the REQ `#p` filter, so a relay participant can ACK
 * spoof before Amber answers (GHSA-5wwx-wf9g-8c69 class).
 *
 * Fix (src/nostr/session.ts): hardenNostrConnectSecretEcho wraps handleEvent so
 * only an exact connectSecret echo binds `remote` (same as applesauce 7+).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateSecretKey, getPublicKey, finalizeEvent } from "nostr-tools";
import { v2 as nip44 } from "nostr-tools/nip44";
import { NostrConnectSigner } from "applesauce-signers";
import { NEVER } from "rxjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sessionSrc = readFileSync(join(root, "src/nostr/session.ts"), "utf8");

NostrConnectSigner.subscriptionMethod = () => NEVER;
NostrConnectSigner.publishMethod = async () => {};

/** Mirror of src/nostr/session.ts hardenNostrConnectSecretEcho for Node proof. */
function hardenNostrConnectSecretEcho(signer) {
  const expected = signer.connectSecret;
  if (!expected) return;
  const original = signer.handleEvent.bind(signer);
  signer.handleEvent = async (event) => {
    if (signer.remote) return original(event);
    try {
      const local = signer.signer;
      let responseStr;
      try {
        responseStr = await local.nip44.decrypt(event.pubkey, event.content);
      } catch {
        try {
          responseStr = await local.nip04.decrypt(event.pubkey, event.content);
        } catch {
          return;
        }
      }
      if (!responseStr) return;
      const response = JSON.parse(responseStr);
      if (response.error || response.result !== expected) return;
    } catch {
      return;
    }
    return original(event);
  };
}

async function sendConnectResult(client, result) {
  const attackerSk = generateSecretKey();
  const attackerPk = getPublicKey(attackerSk);
  const clientPk = await client.signer.getPublicKey();
  const payload = JSON.stringify({ result });
  const conversationKey = nip44.utils.getConversationKey(attackerSk, clientPk);
  const content = nip44.encrypt(payload, conversationKey);
  const event = finalizeEvent(
    {
      kind: 24133,
      created_at: Math.floor(Date.now() / 1000),
      tags: [["p", clientPk]],
      content,
    },
    attackerSk,
  );
  const wait = client.waitForSigner();
  await client.handleEvent(event);
  const outcome = await Promise.race([
    wait.then(() => ({ pinned: true, remote: client.remote, attackerPk })),
    new Promise((resolve) =>
      setTimeout(() => resolve({ pinned: false, remote: client.remote, attackerPk }), 120),
    ),
  ]);
  return outcome;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`ok: ${msg}`);
}

async function main() {
  assert(
    /export function hardenNostrConnectSecretEcho\(/.test(sessionSrc),
    "session.ts exports hardenNostrConnectSecretEcho",
  );
  assert(
    /hardenNostrConnectSecretEcho\(signer\)/.test(sessionSrc) &&
      /function startConnectLogin\(/.test(sessionSrc),
    "startConnectLogin must harden the signer before waitForSigner",
  );
  assert(
    /response\.result !== expected/.test(sessionSrc) &&
      /response\.error \|\| response\.result !== expected/.test(sessionSrc),
    "harden must require secret echo (not bare ack)",
  );

  // Library baseline: bare ack still spoofs without the harden.
  {
    const client = new NostrConnectSigner({ relays: ["wss://127.0.0.1:1"] });
    const out = await sendConnectResult(client, "ack");
    assert(out.pinned && out.remote === out.attackerPk, "unhardened library still pins on bare ack (baseline)");
  }

  // Hardened: bare ack must not pin.
  {
    const client = new NostrConnectSigner({ relays: ["wss://127.0.0.1:1"] });
    hardenNostrConnectSecretEcho(client);
    const out = await sendConnectResult(client, "ack");
    assert(!out.pinned && !out.remote, "hardened signer rejects bare ack");
  }

  // Hardened: wrong secret must not pin.
  {
    const client = new NostrConnectSigner({ relays: ["wss://127.0.0.1:1"] });
    hardenNostrConnectSecretEcho(client);
    const out = await sendConnectResult(client, "not-the-secret");
    assert(!out.pinned && !out.remote, "hardened signer rejects wrong secret");
  }

  // Hardened: echoed URI secret must pin (Amber / NIP-46 path).
  {
    const client = new NostrConnectSigner({ relays: ["wss://127.0.0.1:1"] });
    hardenNostrConnectSecretEcho(client);
    const out = await sendConnectResult(client, client.connectSecret);
    assert(out.pinned && out.remote === out.attackerPk, "hardened signer accepts exact secret echo");
  }

  console.log("verify-nip46-connect-secret: PASS");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
