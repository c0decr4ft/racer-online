/**
 * Regression: Event Mode lobby invites must carry `event: true` end-to-end so
 * JOIN opens Event Mode (casual Multiplayer is rejected by admitClient).
 * Run: node scripts/verify-lobby-invite-event.mjs
 */
import assert from "node:assert/strict";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import {
  emptyLobbyInvites,
  lobbyInvitesForPubkey,
  normalizeLobbyInvites,
} from "../server/lobbyInvites.mjs";

{
  const host = getPublicKey(generateSecretKey());
  const guest = getPublicKey(generateSecretKey());
  let store = emptyLobbyInvites();
  store.invites.push({
    id: "evt-1",
    from: host,
    to: guest,
    fromName: "HOST",
    room: "buyin",
    password: "secretPW",
    trackId: "forest-loop",
    event: true,
    at: Date.now(),
  });
  store.invites.push({
    id: "cas-1",
    from: host,
    to: guest,
    fromName: "HOST",
    room: "casual",
    password: "other",
    trackId: "",
    event: false,
    at: Date.now(),
  });
  store = normalizeLobbyInvites(store);

  const rows = lobbyInvitesForPubkey(store, guest);
  assert.equal(rows.length, 2);
  const eventRow = rows.find((r) => r.id === "evt-1");
  const casualRow = rows.find((r) => r.id === "cas-1");
  assert.equal(eventRow?.event, true, "Event invite must expose event:true to GET");
  assert.equal(eventRow?.password, "secretPW");
  assert.equal(casualRow?.event, false, "Casual invite must stay event:false");
}

{
  // Truthy string / 1 from older writers still normalize to boolean true.
  const host = getPublicKey(generateSecretKey());
  const guest = getPublicKey(generateSecretKey());
  const store = normalizeLobbyInvites({
    invites: [
      {
        id: "evt-str",
        from: host,
        to: guest,
        fromName: "HOST",
        room: "pots",
        password: "pw",
        trackId: "",
        event: "true",
        at: Date.now(),
      },
    ],
    inboxes: {},
  });
  assert.equal(lobbyInvitesForPubkey(store, guest)[0]?.event, true);
}

{
  // Missing event field defaults to false (pre-fix invites stay casual).
  const host = getPublicKey(generateSecretKey());
  const guest = getPublicKey(generateSecretKey());
  const store = normalizeLobbyInvites({
    invites: [
      {
        id: "legacy",
        from: host,
        to: guest,
        fromName: "HOST",
        room: "old",
        password: "pw",
        trackId: "",
        at: Date.now(),
      },
    ],
    inboxes: {},
  });
  assert.equal(lobbyInvitesForPubkey(store, guest)[0]?.event, false);
}

{
  // Disk round-trip keeps the Event Mode stamp.
  const host = getPublicKey(generateSecretKey());
  const guest = getPublicKey(generateSecretKey());
  const json = JSON.stringify(
    normalizeLobbyInvites({
      invites: [
        {
          id: "persist",
          from: host,
          to: guest,
          fromName: "HOST",
          room: "pot",
          password: "pw",
          trackId: "",
          event: true,
          at: Date.now(),
        },
      ],
      inboxes: {},
    }),
  );
  assert.ok(json.includes('"event":true'));
  const reloaded = normalizeLobbyInvites(JSON.parse(json));
  assert.equal(lobbyInvitesForPubkey(reloaded, guest)[0]?.event, true);
}

console.log("verify-lobby-invite-event: ok");
