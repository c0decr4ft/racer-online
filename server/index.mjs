import { WebSocketServer } from "ws";
import { verifyEvent, finalizeEvent, nip19 } from "nostr-tools";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { payments, depositProofs, recordPayout, loadPayouts, savePayouts } from "./payments.mjs";
import { beginLobbyBuyInRefund, listPendingLobbyRefunds } from "./hostLobbyTeardown.mjs";
import { appendActivity, loadActivity, classifyActivityMsg, inferActivityKind, activityStats } from "./activityLog.mjs";
import {
  buildBattleCubes,
  buildDroppedBattleCubes,
  BATTLE_PICKUP_RADIUS,
  BATTLE_PICKUP_POSE_SLACK,
} from "../shared/battleCubes.mjs";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  statSync,
  mkdirSync,
  copyFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { randomInt, randomUUID } from "node:crypto";
import {
  emptyLobbyInvites,
  normalizeLobbyInvites,
  lobbyInvitesForPubkey as listLobbyInvitesForPubkey,
  inboxKeyAuthorized,
  upsertInboxKey,
  verifyLobbyAuthEvent,
  normalizeInboxKey,
} from "./lobbyInvites.mjs";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const ON_RENDER = Boolean(process.env.RENDER);
/** Public base URL for NUT-18 payment-request transports (Render sets RENDER_EXTERNAL_URL). */
function lanBaseUrl() {
  // Phone wallets can't reach 127.0.0.1 — use this machine's LAN address by default
  for (const infos of Object.values(networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info && info.family === "IPv4" && !info.internal) return `http://${info.address}:${PORT}`;
    }
  }
  return `http://127.0.0.1:${PORT}`;
}
const PUBLIC_BASE_URL = (
  process.env.PUBLIC_BASE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  lanBaseUrl()
).replace(/\/+$/, "");
/** When set (or when ../dist exists), serve the built web client from this process. */
const DIST_DIR = process.env.STATIC_DIR
  ? process.env.STATIC_DIR
  : existsSync(join(dirname(fileURLToPath(import.meta.url)), "..", "dist"))
    ? join(dirname(fileURLToPath(import.meta.url)), "..", "dist")
    : null;
// Render builds with Vite base `/` — serve the game at the service root.
// Local/Pages builds use `/racer-online/`.
const STATIC_BASE = (
  process.env.STATIC_BASE !== undefined
    ? process.env.STATIC_BASE
    : ON_RENDER
      ? ""
      : "/racer-online"
).replace(/\/$/, "");
const NET_TICK_MS = 1000 / 30;
/** Seconds of overlap with a burning wreck before that racer ignites too. */
const WRECK_IGNITE_MS = 3_000;
/** Brief separation does not reset the 3s fire-spread timer. */
const WRECK_CONTACT_GRACE_MS = 450;
/** Pause so the field sees everyone burning before the shared restart. */
const ALL_WRECK_RESET_DELAY_MS = 1_600;
/** Binary state frame type — must match src/net/protocol.ts STATE_BIN_TYPE. */
const STATE_BIN_TYPE = 1;
const MAP_VOTE_MS = 20_000;
/** After finish, unclaimed battle shares → developer tip leftover. */
const BATTLE_CLAIM_ABANDON_MS = 10 * 60_000;
const MAX_PLAYERS = 6;
const PLAYER_COLORS = [0xe4eaf2, 0xe23b2e, 0x2a66f0, 0xf0c020, 0x1dbf6a, 0xb44dff, 0xff6b9d, 0x00d4ff];
const DIR = dirname(fileURLToPath(import.meta.url));
/**
 * Durable game-server data (feedback, and ideally tips/activity on the same mount).
 * Render free disks wipe on every deploy — set DATA_DIR to a persistent disk path
 * (e.g. /var/data) so feedback survives GAME_VERSION bumps / redeploys. Not keyed
 * by game version: one inbox for all client builds.
 */
const DATA_DIR = (() => {
  const raw = (process.env.DATA_DIR || "").trim();
  return raw || DIR;
})();
const LEADERBOARD_PATH = join(DIR, "leaderboard.json");
const PRESENCE_PATH = join(DIR, "presence.json");
const PLAYERS_PATH = join(DATA_DIR, "players.json");
const FRIEND_REQUESTS_PATH = join(DATA_DIR, "friend-requests.json");
const LOBBY_INVITES_PATH = join(DATA_DIR, "lobby-invites.json");
const FEEDBACK_PATH = join(DATA_DIR, "feedback.json");
const FEEDBACK_LEGACY_PATH = join(DIR, "feedback.json");
/**
 * Durable feedback mirror across Render free-disk redeploys.
 * JSONBlob died (Cloudflare 404) — same pattern as the leaderboard: a signed
 * replaceable Nostr event on public relays. Prefer DATA_DIR on a persistent
 * disk when you can; relays are the soft backup.
 *
 * Override with FEEDBACK_NOSTR_NSEC (64-char hex). Default key is dedicated to
 * this mirror (write URL was already public on the old blob).
 */
const FEEDBACK_EVENT_KIND = 30078;
const FEEDBACK_D_TAG = "racer-online:feedback";
const FEEDBACK_T_TAG = "racer-online-feedback";
const FRIENDS_D_TAG = "racer-online:friend-requests";
const FRIENDS_T_TAG = "racer-online-friends";
const FEEDBACK_NOSTR_NSEC_HEX = (
  process.env.FEEDBACK_NOSTR_NSEC ||
  "2c9e8cbeee3f50bdd1cfe386babc361a7b68a76f2ce4aae111deef78f2df761d"
).trim().toLowerCase();
const FEEDBACK_NOSTR_SK = (() => {
  if (!/^[0-9a-f]{64}$/.test(FEEDBACK_NOSTR_NSEC_HEX)) return null;
  return Uint8Array.from(Buffer.from(FEEDBACK_NOSTR_NSEC_HEX, "hex"));
})();
/** Where player feedback is emailed (FormSubmit relay — free, no SMTP creds needed). */
const FEEDBACK_EMAIL = (process.env.FEEDBACK_EMAIL || "c0decr4ft.fr@gmail.com").trim();
/**
 * Dev dashboard access — only this Nostr pubkey may read tip stats / withdraw
 * the tip wallet. Default: the DEV_c0decr4ft account (npub1nratkqj…aud4).
 * Override with the DEV_PUBKEY env var.
 */
const DEV_PUBKEY = (
  process.env.DEV_PUBKEY || "98fabb025fc826ca032733ddd18a08f323061ea9c2ff8f9af41c50a07e3d905b"
).trim().toLowerCase();
const DEV_EVENT_KIND = 30078;
const DEV_D_TAG = "racer-online:dev";
const DEV_EVENT_MAX_AGE_S = 600;
const FEEDBACK_RELAY_URL = (
  process.env.FEEDBACK_RELAY_URL || `https://formsubmit.co/ajax/${encodeURIComponent(FEEDBACK_EMAIL)}`
).trim();
/**
 * Resend API key (resend.com — free tier, no domain verification needed when
 * sending to your own account email from onboarding@resend.dev). When set,
 * feedback is delivered through it instead of the flaky FormSubmit relay.
 */
const RESEND_API_KEY = (process.env.RESEND_API_KEY || "").trim();
const GAME_VERSION_LABEL = (() => {
  try {
    return JSON.parse(readFileSync(join(DIR, "..", "package.json"), "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
})();

/** Forward one feedback message to the inbox. Throws on relay failure (caller logs). */
async function sendFeedbackEmailOnce(msg) {
  const subject = `Sats Racer feedback${msg.name ? ` — ${msg.name}` : ""}`;
  // Preferred path: Resend (real email API — reliable, server-side, free tier).
  if (RESEND_API_KEY) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: "Sats Racer <onboarding@resend.dev>",
        to: [FEEDBACK_EMAIL],
        subject,
        text:
          `From: ${msg.name || "anonymous"}\n` +
          `Game version: ${GAME_VERSION_LABEL}\n` +
          `At: ${new Date(msg.createdAt || Date.now()).toISOString()}\n\n` +
          msg.text,
      }),
      signal: AbortSignal.timeout(8_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(String(data?.message || `resend ${res.status}`).slice(0, 140));
    }
    return;
  }
  // Fallback: FormSubmit (needs one-time email activation; rate-limits bursts).
  const res = await fetch(FEEDBACK_RELAY_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      // FormSubmit rejects requests without a Referer (its "web server" anti-spam check)
      Referer: `${PUBLIC_BASE_URL}/`,
    },
    body: JSON.stringify({
      _subject: `Sats Racer feedback${msg.name ? ` — ${msg.name}` : ""}`,
      _template: "box",
      _captcha: "false",
      name: msg.name || "anonymous",
      message: msg.text,
      game_version: GAME_VERSION_LABEL,
      received_at: new Date(msg.createdAt || Date.now()).toISOString(),
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`email relay ${res.status}`);
  // FormSubmit answers HTTP 200 even for rejections — inspect the payload
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* no JSON body */
  }
  if (data && String(data.success) !== "true") {
    throw new Error(String(data.message || "relay rejected").slice(0, 140));
  }
}

/**
 * Forward feedback to the inbox with one retry — FormSubmit rate-limits bursts
 * (429), and a single retry rides out almost all of them.
 */
async function sendFeedbackEmail(msg) {
  try {
    await sendFeedbackEmailOnce(msg);
  } catch (err) {
    console.warn(`[feedback] email relay failed, retrying in 2.5s:`, err?.message || err);
    await new Promise((r) => setTimeout(r, 2500));
    await sendFeedbackEmailOnce(msg);
  }
}
const MAX_BOARD = 200;
const MAX_FEEDBACK = 80;
const FEEDBACK_TEXT_MAX = 500;
const FEEDBACK_NAME_MAX = 24;
const NAME_MAX = 15;
const PRESENCE_STALE_MS = 75_000;
const PRESENCE_KEEP_HOURS = 14 * 24;
const PRESENCE_HISTORY_EPOCH = 2;
const PRESENCE_MAX_SAMPLES = 2_000;

const TRACK_IDS = [
  "forest-loop",
  "harbor-circuit",
  "summit-pass",
  "meadow-sweep",
  "canyon-cut",
  "oval-circuit",
];
const DEFAULT_TRACK_ID = TRACK_IDS[0];

/** Letters, digits, space, underscore — trim, strip control/weird chars, cap length. */
function sanitizeDriverName(raw) {
  const cleaned = String(raw ?? "")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N} _]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAME_MAX)
    .trim();
  return cleaned || "RACER";
}

function normalizeTrackId(raw) {
  const id = String(raw ?? "").trim();
  return TRACK_IDS.includes(id) ? id : DEFAULT_TRACK_ID;
}

function normalizeKind(raw) {
  return String(raw ?? "").toLowerCase() === "bike" ? "bike" : "car";
}

function normalizeWeather(raw) {
  const m = String(raw ?? "").toLowerCase();
  return m === "night" || m === "rain" ? m : "dry";
}

function normalizeSessionId(raw) {
  const id = String(raw ?? "").trim();
  if (id.length < 8 || id.length > 80) return null;
  if (!/^[A-Za-z0-9_\-:]+$/.test(id)) return null;
  return id;
}

/** @typedef {{ id: string, name: string, color: number, accent: number, kind: string, pubkey?: string, x: number, z: number, h: number, s: number, g: string, lap: number }} Pose */
/** @typedef {{ id: string, name: string, color: number, room: string, ws: import('ws').WebSocket, pose: Pose, lastPoseAt: number }} Client */
/** @typedef {{ trackId: string, order: number }} TrackVote */
/** @typedef {{ paymentHash: string, paymentRequest: string, bolt11?: string, paidAt: number, netSats?: number }} BuyIn */
/** @typedef {{ at: number, level: 'info' | 'warn' | 'error', msg: string }} PotLogEntry */
/** @typedef {{ tipSats: number, tipCollected: boolean, tipToken: string }} BattleClaimTip */
/** @typedef {{ name: string, password: string, maxPlayers: number, trackId: string, kind: string, weather: string, hostId: string, phase: 'lobby' | 'racing' | 'finished' | 'starting', winnerId: string, voteOptions: string[], votes: Map<string, TrackVote>, voteOrder: number, voteEndsAt: number, wreckedIds: Set<string>, raceStartedAt: number, fireContactMs: Map<string, number>, fireContactLast: Map<string, number>, allWreckResetAt: number, clients: Map<string, Client>, isEvent: boolean, eventMode: 'race' | 'battle', buyInSats: number, buyInFeeSats: number, buyIns: Map<string, BuyIn>, potSats: number, potId: string, potClaimed: boolean, potLogs: PotLogEntry[], payoutTipSats: number, payoutTipCollected: boolean, payoutTipToken: string, battleCubes: Map<number, { id: number, x: number, z: number, sats: number, tier: string, takenBy: string }>, battleEarnings: Map<string, number>, battleClaimable: Map<string, number>, battleClaimedIds: Set<string>, battleClaimTips: Map<string, BattleClaimTip>, battleClaimDeadline: number, battleLeftoverSats: number, battleLeftoverCollected: boolean, battleLeftoverToken: string }} Room */

/** Persist a debug line on the event pot (disk + in-memory) so the DEV table can show it. */
function potLog(room, level, msg) {
  if (!room?.isEvent || !room.potId) return;
  const entry = {
    at: Date.now(),
    level: level === "warn" || level === "error" ? level : "info",
    msg: String(msg || "").slice(0, 240),
  };
  if (!entry.msg) return;
  room.potLogs = [...(room.potLogs || []), entry].slice(-80);
  void payments.appendPotLog?.(room.potId, entry, { roomName: room.name }).catch((err) => {
    console.warn("[event] pot log failed:", err?.message || err);
  });
  // Also land in the durable developer activity feed (survives room close).
  appendActivity({
    at: entry.at,
    type: classifyActivityMsg(entry.msg),
    kind: inferActivityKind(entry.msg),
    room: room.name,
    detail: entry.msg,
    level: entry.level,
    mock: payments.mock,
  });
}

/** Durable activity line for ordinary multiplayer rooms (no event pot file). */
function roomActivity(room, kind, detail, extra = {}) {
  if (!room || room.isEvent) return;
  appendActivity({
    type: "game",
    kind,
    room: room.name,
    detail,
    level: "info",
    ...extra,
  });
}

/** Room / WS failure that should show up red (or amber) in ACTIVITY. */
function logRoomError(detail, extra = {}) {
  const level = extra.level === "error" ? "error" : "warn";
  appendActivity({
    type: "game",
    kind: "room-error",
    ...extra,
    detail,
    level,
    ...(level === "error" ? { ok: false } : {}),
  });
}

function mergePotLogs(a, b) {
  const seen = new Set();
  const out = [];
  for (const e of [...(a || []), ...(b || [])]) {
    if (!e?.msg) continue;
    const key = `${e.at}|${e.msg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      at: Number(e.at) || 0,
      level: e.level === "warn" || e.level === "error" ? e.level : "info",
      msg: String(e.msg).slice(0, 240),
    });
  }
  return out.sort((x, y) => x.at - y.at).slice(-24);
}

/** @typedef {{ name: string, timeMs: number, bestLapMs?: number, at: number, trackId?: string, pubkey: string, eventId?: string }} BoardEntry */
/** @typedef {Record<string, BoardEntry[]>} BoardStore */
/** @typedef {{ at: number, count: number }} PresenceSample */
/** @typedef {{ buckets: Record<string, number>, samples: PresenceSample[], sessions: Record<string, number>, updatedAt: number, historyEpoch: number }} PresenceStore */

/** @type {Map<string, Room>} */
const rooms = new Map();

const MIN_PLAYERS_CAP = 2;
const DEFAULT_MAX_PLAYERS = 6;

function sanitizeRoomName(raw) {
  return (
    String(raw || "circuit")
      .replace(/[^\w\- ]/g, "")
      .trim()
      .slice(0, 24) || "circuit"
  );
}

function sanitizePassword(raw) {
  return String(raw ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .slice(0, 32);
}

function clampMaxPlayers(raw) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return DEFAULT_MAX_PLAYERS;
  return Math.max(MIN_PLAYERS_CAP, Math.min(MAX_PLAYERS, n));
}

const MIN_BUYIN_SATS = 1;
const MAX_BUYIN_SATS = 1_000_000;

function clampBuyIn(raw) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < MIN_BUYIN_SATS) return 0;
  return Math.min(MAX_BUYIN_SATS, n);
}

function normalizeColor(raw, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.round(n) & 0xffffff;
}

/** Lowercased 64-hex Nostr pubkey, or null. */
function normalizePubkey(raw) {
  const pk = String(raw ?? "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(pk) ? pk : null;
}

const SCORE_EVENT_KIND = 30078;
const SCORE_D_PREFIX = "racer-online:";
/** Reject sub-15s totals — real 3-lap runs are slower; blocks e2e spam (~6.8s). */
const SCORE_MIN_TIME_MS = 15_000;
const SCORE_MAX_TIME_MS = 3_600_000;
const SCORE_FUTURE_SKEW_S = 900;
const SCORE_MAX_AGE_S = 365 * 24 * 3600;
/** Public relays the client already publishes signed scores to — the durable
 * board store. leaderboard.json on disk is only a cache: any fresh instance
 * (redeploy) rebuilds its board from these. */
const SCORE_RELAYS = ["wss://nos.lol", "wss://relay.primal.net"];
const BOARD_RELAY_REFRESH_MS = 15 * 60_000;

/**
 * Verify a signed dev-auth event (kind 30078, d = racer-online:dev, fresh,
 * signed by DEV_PUBKEY). Returns true or throws { status, message }.
 */
function verifyDevEvent(event) {
  if (!/^[0-9a-f]{64}$/.test(DEV_PUBKEY)) {
    throw { status: 503, message: "dev dashboard not configured on this server" };
  }
  if (!event || typeof event !== "object") throw { status: 400, message: "signed auth event required" };
  if (event.kind !== DEV_EVENT_KIND) throw { status: 400, message: "wrong event kind" };
  const pubkey = normalizePubkey(event.pubkey);
  if (!pubkey || pubkey !== DEV_PUBKEY) throw { status: 403, message: "not the dev account" };
  const tags = Array.isArray(event.tags) ? event.tags : [];
  const d = tags.find((t) => Array.isArray(t) && t[0] === "d")?.[1] ?? "";
  if (d !== DEV_D_TAG) throw { status: 400, message: "wrong auth tag" };
  const createdAt = Number(event.created_at);
  const nowS = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(createdAt) || Math.abs(nowS - createdAt) > DEV_EVENT_MAX_AGE_S) {
    throw { status: 400, message: "stale auth event — retry" };
  }
  try {
    if (!verifyEvent(event)) throw new Error("bad sig");
  } catch {
    throw { status: 400, message: "invalid signature" };
  }
  return true;
}

/**
 * Sweep leftover bearer tip tokens into the tip wallet. The mint swap burns
 * those secrets so they can't be double-spent. Tokens never leave the server.
 */
async function sweepPendingTipTokens() {
  if (payments.mock) return 0;
  const list = loadPayouts();
  let swept = 0;
  for (const r of list) {
    if (!r || r.mock || r.collected || r.claimedAt || !r.tipToken || !(Number(r.tipSats) > 0)) continue;
    try {
      const net = await payments.receiveTipToken(r.tipToken, Number(r.tipSats));
      r.collected = true;
      r.collectedAt = Date.now();
      r.tipSats = Number.isFinite(net) && net > 0 ? net : r.tipSats;
      delete r.tipToken;
      swept += 1;
    } catch (err) {
      console.warn(`[dev] tip sweep failed (${r.room}):`, err?.message || err);
      appendActivity({
        type: "payment",
        kind: "payment-failed",
        room: String(r.room || "").slice(0, 48),
        detail: `Tip sweep failed: ${String(err?.message || err).slice(0, 160)}`,
        level: "error",
        tipSats: Number(r.tipSats) || undefined,
        ok: false,
      });
    }
  }
  if (swept > 0) savePayouts(list);
  return swept;
}

/** After the withdraw token is copied, those tips have left the server wallet. */
function markCollectedTipsClaimed() {
  const list = loadPayouts();
  const now = Date.now();
  let changed = false;
  for (const r of list) {
    if (!r || r.mock || r.claimedAt) continue;
    if (r.collected === true || Number.isFinite(Number(r.collectedAt))) {
      r.claimedAt = now;
      changed = true;
    }
  }
  if (changed) savePayouts(list);
}

/** Tip stats + history for the dev dashboard (live tips only; mock = test money). */
async function devTipsSummary() {
  await sweepPendingTipTokens().catch((err) => {
    console.warn("[dev] tip sweep skipped:", err?.message || err);
    appendActivity({
      type: "payment",
      kind: "payment-failed",
      detail: `Tip sweep skipped: ${String(err?.message || err).slice(0, 160)}`,
      level: "warn",
      ok: false,
    });
  });
  const walletSats = Math.max(0, Math.round(Number(await payments.tipBalanceSats()) || 0));
  const withdrawnSats = Math.max(0, Math.round(Number(payments.withdrawnSats()) || 0));
  const pendingWithdraw = payments.pendingWithdraw();
  const walletEmpty = walletSats === 0 && !pendingWithdraw;
  const list = loadPayouts()
    .filter((r) => r && Number.isFinite(Number(r.tipSats)))
    .map((r) => {
      const collected =
        r.collected === true || Number.isFinite(Number(r.collectedAt)) || Number.isFinite(Number(r.claimedAt));
      const claimed = Number.isFinite(Number(r.claimedAt)) || (walletEmpty && collected && r.mock !== true);
      return {
        at: Number(r.at) || 0,
        room: String(r.room || ""),
        potSats: Number(r.potSats) || 0,
        tipSats: Math.max(0, Math.round(Number(r.tipSats))),
        tipPercent: Number(r.tipPercent) || 0,
        mock: r.mock === true,
        collected,
        claimed,
      };
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, 50);
  const live = list.filter((t) => !t.mock);
  const sum = (rows) => rows.reduce((a, t) => a + t.tipSats, 0);
  const failed = live.filter((t) => !t.collected && t.tipSats > 0);
  let custody = { mock: payments.mock, mintUrl: payments.mintUrl, pot: null, tip: null, error: null };
  try {
    custody = await payments.auditCustody();
  } catch (err) {
    custody.error = String(err?.message || err).slice(0, 160);
  }
  const potAudits = Array.isArray(custody.pots) ? custody.pots : [];
  const auditByPot = new Map(potAudits.map((p) => [String(p.potId || p.label || ""), p]));
  const seenPots = new Set();
  const events = [];
  for (const room of rooms.values()) {
    if (!room.isEvent) continue;
    const audit = auditByPot.get(room.potId) || null;
    if (room.potId) seenPots.add(room.potId);
    const remaining =
      (audit?.unspentSats || 0) > 0 || (audit?.localSats || 0) > 0 || (audit?.proofs || 0) > 0;
    // Claimed empty pots drop off the table — leftover money still shows.
    if (room.potClaimed && !remaining) continue;
    events.push({
      potId: room.potId || "",
      name: room.name,
      live: true,
      leftover: false,
      phase: room.phase,
      players: room.clients.size,
      paid: [...room.buyIns.values()].filter((b) => b.paidAt > 0).length,
      buyInSats: room.buyInSats || 0,
      potSats: room.potSats || 0,
      potClaimed: room.potClaimed === true,
      localSats: audit?.localSats ?? 0,
      unspentSats: audit?.unspentSats ?? 0,
      spentSats: audit?.spentSats ?? 0,
      pendingSats: audit?.pendingSats ?? 0,
      proofs: audit?.proofs ?? 0,
      mintUrl: audit?.mintUrl || payments.mintUrl,
      orphaned: audit?.orphaned === true,
      error: audit?.error || null,
      rescueToken: audit?.rescueToken || null,
      logs: mergePotLogs(room.potLogs, audit?.logs),
    });
  }
  for (const audit of potAudits) {
    const id = String(audit.potId || audit.label || "");
    if (!id || seenPots.has(id)) continue;
    const hasMoney = (audit.localSats || 0) > 0 || (audit.unspentSats || 0) > 0 || (audit.proofs || 0) > 0;
    if (!hasMoney) continue;
    const claimed = (audit.logs || []).some((e) => /\bclaimed\b/i.test(String(e?.msg || "")));
    events.push({
      potId: id,
      name: audit.roomName || (id === "legacy" ? "legacy pot" : "offline event"),
      live: false,
      leftover: true,
      phase: "offline",
      players: 0,
      paid: 0,
      buyInSats: 0,
      potSats: 0,
      potClaimed: claimed,
      localSats: audit.localSats || 0,
      unspentSats: audit.unspentSats || 0,
      spentSats: audit.spentSats || 0,
      pendingSats: audit.pendingSats || 0,
      proofs: audit.proofs || 0,
      mintUrl: audit.mintUrl || payments.mintUrl,
      orphaned: audit.orphaned === true,
      error: audit.error || null,
      rescueToken: audit.rescueToken || null,
      logs: mergePotLogs([], audit.logs),
    });
  }
  events.sort((a, b) => Number(b.live) - Number(a.live) || String(a.name).localeCompare(String(b.name)));
  let activity = [];
  try {
    activity = loadActivity(120);
  } catch (err) {
    console.warn("[activity] load failed:", err?.message || err);
    activity = [];
  }
  return {
    ok: true,
    mint: payments.mintUrl,
    count: live.length,
    earnedSats: sum(live.filter((t) => t.collected)),
    pendingSats: walletSats,
    walletSats,
    pendingCount: failed.length,
    claimedSats: withdrawnSats,
    withdrawnSats,
    pendingWithdraw: pendingWithdraw
      ? { amountSats: pendingWithdraw.amountSats, at: pendingWithdraw.at, token: pendingWithdraw.token }
      : null,
    tips: list,
    custody,
    events,
    activity,
  };
}

/** Dev feedback inbox: newest first, with read state (read = dismissed from view). */
function feedbackListFromStore(store) {
  return store.messages.map((m) => ({
    id: m.id,
    text: m.text,
    name: m.name,
    createdAt: m.createdAt,
    read: Number.isFinite(Number(m.readAt)),
  }));
}

function devFeedbackList() {
  return feedbackListFromStore(loadFeedback());
}

/**
 * Serialize load→mutate→save on feedback.json. Concurrent POSTs and
 * writeFileSync's truncate-then-write used to interleave: a tear-read hit
 * JSON.parse → empty messages → save wiped the durable private inbox (and
 * could poison the Nostr mirror).
 */
let feedbackTail = Promise.resolve();
function withFeedbackLock(fn) {
  const run = feedbackTail.catch(() => {}).then(fn);
  feedbackTail = run.then(
    () => {},
    () => {},
  );
  return run;
}

/** Mark one feedback message read (dismissed). Returns updated inbox. */
async function markFeedbackRead(id) {
  return withFeedbackLock(async () => {
    const store = loadFeedback({ allowEmptyOnCorrupt: false });
    let changed = false;
    for (const m of store.messages) {
      if (m.id === id && !Number.isFinite(Number(m.readAt))) {
        m.readAt = Date.now();
        changed = true;
      }
    }
    if (changed) saveFeedback(store);
    return feedbackListFromStore(store);
  });
}

/** Permanently delete one feedback message. Returns updated inbox. */
async function deleteFeedback(id) {
  return withFeedbackLock(async () => {
    const store = loadFeedback({ allowEmptyOnCorrupt: false });
    const before = store.messages.length;
    store.messages = store.messages.filter((m) => m.id !== id);
    if (store.messages.length !== before) saveFeedback(store);
    return feedbackListFromStore(store);
  });
}

/**
 * Validate + verify a signed leaderboard score event (kind 30078).
 * Returns { name, timeMs, bestLapMs, at, trackId, pubkey, eventId } or null.
 */
function verifyScoreEvent(event) {
  if (!event || typeof event !== "object") return null;
  if (event.kind !== SCORE_EVENT_KIND) return null;
  const pubkey = normalizePubkey(event.pubkey);
  if (!pubkey) return null;
  const tags = Array.isArray(event.tags) ? event.tags : [];
  const dTag = tags.find((t) => Array.isArray(t) && t[0] === "d");
  const d = dTag && typeof dTag[1] === "string" ? dTag[1] : "";
  if (!d.startsWith(SCORE_D_PREFIX)) return null;
  const trackId = d.slice(SCORE_D_PREFIX.length);
  if (!TRACK_IDS.includes(trackId)) return null;

  let content;
  try {
    content = JSON.parse(typeof event.content === "string" ? event.content : "{}");
  } catch {
    return null;
  }
  const timeMs = Math.round(Number(content.timeMs));
  if (!Number.isFinite(timeMs) || timeMs < SCORE_MIN_TIME_MS || timeMs > SCORE_MAX_TIME_MS) return null;
  const createdAt = Number(event.created_at);
  const nowS = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(createdAt) || createdAt > nowS + SCORE_FUTURE_SKEW_S || createdAt < nowS - SCORE_MAX_AGE_S) {
    return null;
  }
  try {
    if (!verifyEvent(event)) return null;
  } catch {
    return null;
  }

  const bestRaw = content.bestLapMs != null ? Math.round(Number(content.bestLapMs)) : undefined;
  return {
    name: typeof content.name === "string" ? content.name : "",
    timeMs,
    bestLapMs: bestRaw != null && Number.isFinite(bestRaw) && bestRaw > 0 ? bestRaw : undefined,
    at: createdAt * 1000,
    trackId,
    pubkey,
    eventId: typeof event.id === "string" ? event.id : undefined,
  };
}

/** @returns {BoardStore} */
function emptyStore() {
  /** @type {BoardStore} */
  const store = {};
  for (const id of TRACK_IDS) store[id] = [];
  return store;
}

/** @returns {BoardStore} */
function loadStore() {
  try {
    if (!existsSync(LEADERBOARD_PATH)) return emptyStore();
    const raw = JSON.parse(readFileSync(LEADERBOARD_PATH, "utf8"));
    const store = emptyStore();
    if (Array.isArray(raw)) {
      store[DEFAULT_TRACK_ID] = sortBoard(raw, DEFAULT_TRACK_ID);
      return store;
    }
    if (raw && typeof raw === "object") {
      if (raw.byTrack && typeof raw.byTrack === "object") {
        for (const [id, list] of Object.entries(raw.byTrack)) {
          const tid = normalizeTrackId(id);
          if (!Array.isArray(list)) continue;
          // Merge when legacy / unknown ids collapse onto the same track
          store[tid] = sortBoard([...(store[tid] || []), ...list], tid);
        }
        return store;
      }
      if (Array.isArray(raw.entries)) {
        store[DEFAULT_TRACK_ID] = sortBoard(raw.entries, DEFAULT_TRACK_ID);
      }
    }
    return store;
  } catch {
    return emptyStore();
  }
}

/** @param {BoardStore} store */
function saveStore(store) {
  /** @type {BoardStore} */
  const byTrack = {};
  for (const id of TRACK_IDS) byTrack[id] = sortBoard(store[id] || [], id);
  writeFileSync(LEADERBOARD_PATH, JSON.stringify({ byTrack }, null, 2));
}

/**
 * Merge signed score events from the public relays into the local board.
 * The relays are the durable store — a redeployed instance rebuilds here.
 * Merge keeps each racer's fastest time per track (sortBoard dedupe), so a
 * sync can never downgrade a local best.
 */
async function syncBoardFromRelays() {
  try {
    const { SimplePool } = await import("nostr-tools");
    const pool = new SimplePool();
    let events = [];
    try {
      events = await pool.querySync(
        SCORE_RELAYS,
        { kinds: [SCORE_EVENT_KIND], "#t": ["racer-online"], limit: 300 },
      );
    } finally {
      pool.close(SCORE_RELAYS);
    }
    const store = loadStore();
    let merged = 0;
    for (const ev of events) {
      const score = verifyScoreEvent(ev);
      if (!score) continue;
      store[score.trackId] = sortBoard([...(store[score.trackId] || []), score], score.trackId);
      merged++;
    }
    if (merged > 0) {
      saveStore(store);
      reseedPlayersFromLeaderboard();
    }
    console.log(`[board] relay sync — ${merged} signed scores merged, ${events.length} events seen`);
  } catch (err) {
    console.warn("[board] relay sync failed:", err?.message || err);
  }
}

/**
 * Normalize + rank a track board. One best time per signed racer (pubkey).
 * Older rows without a pubkey are kept too (one row per name + time) so a
 * reload cannot throw historical scores away. Fastest first, top MAX_BOARD.
 * @param {BoardEntry[]} entries @param {string} [trackId]
 */
function sortBoard(entries, trackId) {
  const tid = trackId ? normalizeTrackId(trackId) : undefined;
  const cleaned = [...entries]
    .filter((e) => e && Number.isFinite(e.timeMs) && e.timeMs > 0)
    .map((e) => {
      const pubkey = normalizePubkey(e.pubkey);
      return {
        name: sanitizeDriverName(e.name),
        timeMs: Math.round(e.timeMs),
        bestLapMs: e.bestLapMs != null ? Math.round(e.bestLapMs) : undefined,
        at: e.at || Date.now(),
        trackId: tid || (e.trackId ? normalizeTrackId(e.trackId) : undefined),
        pubkey: pubkey || undefined,
        eventId: typeof e.eventId === "string" ? e.eventId : undefined,
      };
    });

  /** @type {Map<string, BoardEntry>} */
  const byKey = new Map();
  for (const e of cleaned) {
    const key = e.pubkey ? `pk:${e.pubkey}` : `legacy:${e.name.toLowerCase()}|${e.timeMs}`;
    const prev = byKey.get(key);
    if (
      !prev ||
      e.timeMs < prev.timeMs ||
      (e.timeMs === prev.timeMs && (e.at || 0) < (prev.at || 0))
    ) {
      byKey.set(key, e);
    }
  }

  return [...byKey.values()]
    .sort((a, b) => a.timeMs - b.timeMs || (a.at || 0) - (b.at || 0))
    .slice(0, MAX_BOARD);
}

function hourKey(ms) {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const h = String(d.getUTCHours()).padStart(2, "0");
  return `${y}-${m}-${day}T${h}`;
}

function hourKeyToMs(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/.exec(key);
  if (!m) return 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]);
}

/** @returns {PresenceStore} */
function emptyPresence() {
  return { buckets: {}, samples: [], sessions: {}, updatedAt: 0, historyEpoch: PRESENCE_HISTORY_EPOCH };
}

/** @returns {PresenceStore} */
function loadPresence() {
  try {
    if (!existsSync(PRESENCE_PATH)) return emptyPresence();
    const raw = JSON.parse(readFileSync(PRESENCE_PATH, "utf8"));
    return prunePresence(parsePresence(raw));
  } catch {
    return emptyPresence();
  }
}

/** @param {unknown} data @returns {PresenceStore} */
function parsePresence(data) {
  const store = emptyPresence();
  if (!data || typeof data !== "object") return store;
  const obj = /** @type {Partial<PresenceStore>} */ (data);
  const epoch =
    typeof obj.historyEpoch === "number" && Number.isFinite(obj.historyEpoch)
      ? Math.round(obj.historyEpoch)
      : 0;
  store.historyEpoch = epoch;
  if (epoch >= PRESENCE_HISTORY_EPOCH && obj.buckets && typeof obj.buckets === "object") {
    for (const [k, v] of Object.entries(obj.buckets)) {
      if (/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(k) && typeof v === "number" && Number.isFinite(v) && v >= 0) {
        store.buckets[k] = Math.max(0, Math.round(v));
      }
    }
  }
  if (Array.isArray(obj.samples)) {
    for (const row of obj.samples) {
      if (
        row &&
        typeof row.at === "number" &&
        Number.isFinite(row.at) &&
        row.at > 0 &&
        typeof row.count === "number" &&
        Number.isFinite(row.count) &&
        row.count >= 0
      ) {
        store.samples.push({ at: Math.round(row.at), count: Math.round(row.count) });
      }
    }
    store.samples.sort((a, b) => a.at - b.at);
    store.samples = store.samples.slice(-PRESENCE_MAX_SAMPLES);
  }
  if (obj.sessions && typeof obj.sessions === "object") {
    for (const [id, at] of Object.entries(obj.sessions)) {
      if (typeof id === "string" && id.length >= 8 && typeof at === "number" && Number.isFinite(at) && at > 0) {
        store.sessions[id] = Math.round(at);
      }
    }
  }
  if (typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt)) {
    store.updatedAt = Math.round(obj.updatedAt);
  }
  return store;
}

/** @param {PresenceStore} store @param {number} [now] */
function prunePresence(store, now = Date.now()) {
  /** @type {Record<string, number>} */
  const sessions = {};
  for (const [id, at] of Object.entries(store.sessions)) {
    if (now - at <= PRESENCE_STALE_MS) sessions[id] = at;
  }
  const cutoff = now - PRESENCE_KEEP_HOURS * 3_600_000;
  /** @type {Record<string, number>} */
  const buckets = {};
  if (store.historyEpoch >= PRESENCE_HISTORY_EPOCH) {
    for (const [k, v] of Object.entries(store.buckets)) {
      const at = hourKeyToMs(k);
      if (at >= cutoff) buckets[k] = v;
    }
  }
  return {
    buckets,
    samples: store.samples
      .filter((sample) => sample.at >= cutoff)
      .slice(-PRESENCE_MAX_SAMPLES),
    sessions,
    updatedAt: store.updatedAt,
    historyEpoch: Math.max(store.historyEpoch, PRESENCE_HISTORY_EPOCH),
  };
}

/** @param {PresenceStore} store */
function savePresence(store) {
  const body = prunePresence(store);
  body.historyEpoch = PRESENCE_HISTORY_EPOCH;
  writeFileSync(PRESENCE_PATH, JSON.stringify(body, null, 2));
  return body;
}

function sanitizeFeedbackText(raw) {
  return String(raw ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, FEEDBACK_TEXT_MAX);
}

function sanitizeFeedbackName(raw) {
  if (raw == null) return undefined;
  const cleaned = String(raw)
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N} _\-.]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, FEEDBACK_NAME_MAX)
    .trim();
  return cleaned || undefined;
}

function normalizeFeedbackMessage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const text = sanitizeFeedbackText(raw.text);
  if (!text) return null;
  const createdAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
      ? Math.round(raw.createdAt)
      : Date.now();
  const id = String(raw.id ?? "").trim() || `fb-${Date.now().toString(36)}`;
  const name = sanitizeFeedbackName(raw.name);
  const readAt =
    typeof raw.readAt === "number" && Number.isFinite(raw.readAt) && raw.readAt > 0
      ? Math.round(raw.readAt)
      : undefined;
  const msg = name ? { id, text, createdAt, name } : { id, text, createdAt };
  if (readAt !== undefined) msg.readAt = readAt;
  return msg;
}

/** Normalize a raw feedback store (disk or blob) into sorted unique messages. */
function normalizeFeedbackStore(raw) {
  const list = Array.isArray(raw?.messages) ? raw.messages : Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const messages = [];
  for (const row of list) {
    const msg = normalizeFeedbackMessage(row);
    if (!msg || seen.has(msg.id)) continue;
    seen.add(msg.id);
    messages.push(msg);
  }
  messages.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  return { messages: messages.slice(0, MAX_FEEDBACK) };
}

/** Union two stores by id — keep readAt if either side has it. */
function mergeFeedbackStores(a, b) {
  const byId = new Map();
  for (const row of [...(a?.messages || []), ...(b?.messages || [])]) {
    const msg = normalizeFeedbackMessage(row);
    if (!msg) continue;
    const prev = byId.get(msg.id);
    if (!prev) {
      byId.set(msg.id, msg);
      continue;
    }
    const readAt = [prev.readAt, msg.readAt].find((n) => Number.isFinite(Number(n)));
    const newer = msg.createdAt >= prev.createdAt ? msg : prev;
    if (readAt !== undefined) newer.readAt = Math.round(Number(readAt));
    byId.set(msg.id, newer);
  }
  const messages = [...byId.values()].sort(
    (x, y) => y.createdAt - x.createdAt || x.id.localeCompare(y.id),
  );
  return { messages: messages.slice(0, MAX_FEEDBACK) };
}

/** One-time: copy legacy server/feedback.json into DATA_DIR when mounting a disk. */
function migrateFeedbackToDataDir() {
  if (FEEDBACK_PATH === FEEDBACK_LEGACY_PATH) return;
  if (existsSync(FEEDBACK_PATH) || !existsSync(FEEDBACK_LEGACY_PATH)) return;
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    copyFileSync(FEEDBACK_LEGACY_PATH, FEEDBACK_PATH);
    console.log(`[feedback] migrated ${FEEDBACK_LEGACY_PATH} → ${FEEDBACK_PATH}`);
  } catch (err) {
    console.warn(`[feedback] migrate failed:`, err?.message || err);
  }
}

/**
 * @param {{ allowEmptyOnCorrupt?: boolean }} [opts]
 * @returns {{ messages: object[] }}
 */
function loadFeedback(opts = {}) {
  const allowEmptyOnCorrupt = opts.allowEmptyOnCorrupt !== false;
  migrateFeedbackToDataDir();
  try {
    if (!existsSync(FEEDBACK_PATH)) return { messages: [] };
    return normalizeFeedbackStore(JSON.parse(readFileSync(FEEDBACK_PATH, "utf8")));
  } catch (err) {
    // Mutations must not treat a torn/corrupt file as empty and overwrite it.
    if (!allowEmptyOnCorrupt && existsSync(FEEDBACK_PATH)) throw err;
    return { messages: [] };
  }
}

/** Best-effort mirror to public Nostr relays (survives empty-disk redeploys). */
async function mirrorFeedbackBlob(store) {
  if (!FEEDBACK_NOSTR_SK) return;
  try {
    const body = normalizeFeedbackStore(store);
    const { SimplePool } = await import("nostr-tools");
    const template = {
      kind: FEEDBACK_EVENT_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ["d", FEEDBACK_D_TAG],
        ["t", FEEDBACK_T_TAG],
      ],
      content: JSON.stringify(body),
    };
    const event = finalizeEvent(template, FEEDBACK_NOSTR_SK);
    const pool = new SimplePool();
    try {
      await Promise.any(pool.publish(SCORE_RELAYS, event));
    } finally {
      pool.close(SCORE_RELAYS);
    }
  } catch (err) {
    console.warn(`[feedback] nostr mirror failed:`, err?.message || err);
  }
}

/**
 * After redeploy, local disk is often empty — pull the Nostr replaceable event
 * and merge. Union-by-id so a stale/empty remote cannot wipe fresher local rows.
 */
async function hydrateFeedbackFromBlob() {
  if (!FEEDBACK_NOSTR_SK) return;
  try {
    const { SimplePool, getPublicKey } = await import("nostr-tools");
    const pubkey = getPublicKey(FEEDBACK_NOSTR_SK);
    const pool = new SimplePool();
    let events = [];
    try {
      events = await pool.querySync(SCORE_RELAYS, {
        kinds: [FEEDBACK_EVENT_KIND],
        authors: [pubkey],
        "#d": [FEEDBACK_D_TAG],
        limit: 5,
      });
    } finally {
      pool.close(SCORE_RELAYS);
    }
    if (!events.length) {
      console.log("[feedback] nostr hydrate — no mirror event yet");
      return;
    }
    events.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    let remote = { messages: [] };
    for (const ev of events) {
      try {
        if (!verifyEvent(ev)) continue;
        remote = normalizeFeedbackStore(JSON.parse(ev.content || "{}"));
        break;
      } catch {
        /* try next */
      }
    }
    if (!remote.messages.length) return;
    await withFeedbackLock(async () => {
      const local = loadFeedback({ allowEmptyOnCorrupt: false });
      const merged = mergeFeedbackStores(local, remote);
      if (JSON.stringify(merged) === JSON.stringify(local)) {
        console.log(
          `[feedback] nostr hydrate — already have ${local.messages.length} messages`,
        );
        return;
      }
      saveFeedback(merged, { mirror: false });
      console.log(
        `[feedback] hydrated from nostr — ${local.messages.length} → ${merged.messages.length} messages @ ${FEEDBACK_PATH}`,
      );
    });
  } catch (err) {
    console.warn(`[feedback] nostr hydrate failed:`, err?.message || err);
  }
}

/**
 * @param {{ messages: object[] }} store
 * @param {{ mirror?: boolean }} [opts]
 */
function saveFeedback(store, opts = {}) {
  const body = normalizeFeedbackStore(store);
  if (DATA_DIR !== DIR) mkdirSync(DATA_DIR, { recursive: true });
  const payload = JSON.stringify(body, null, 2);
  // Atomic replace: readers never observe a truncated mid-write file.
  const tmp = `${FEEDBACK_PATH}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, payload);
    renameSync(tmp, FEEDBACK_PATH);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    console.warn(`[feedback] write failed:`, FEEDBACK_PATH, err?.message || err);
    throw err;
  }
  if (opts.mirror !== false) void mirrorFeedbackBlob(body);
  return body;
}

/** @param {PresenceStore} store @param {number} [now] */
function activePresenceCount(store, now = Date.now()) {
  let n = 0;
  for (const at of Object.values(store.sessions)) {
    if (now - at <= PRESENCE_STALE_MS) n += 1;
  }
  return n;
}

/** @param {PresenceStore} store @param {number} [now] */
function recordPresencePeak(store, now = Date.now()) {
  const peak = activePresenceCount(store, now);
  const key = hourKey(now);
  store.buckets[key] = Math.max(store.buckets[key] ?? 0, peak);
  recordPresenceSample(store, now, peak);
  store.updatedAt = now;
  store.historyEpoch = PRESENCE_HISTORY_EPOCH;
}

/** Record changes rather than hourly peaks so the graph can move down and back up. */
function recordPresenceSample(store, now = Date.now(), count = activePresenceCount(store, now)) {
  const last = store.samples.at(-1);
  if (!last || last.count !== count) {
    store.samples.push({ at: now, count });
    if (store.samples.length > PRESENCE_MAX_SAMPLES) {
      store.samples.splice(0, store.samples.length - PRESENCE_MAX_SAMPLES);
    }
  }
}

/** @param {PresenceStore} store */
function presenceSnapshot(store) {
  const pruned = prunePresence(store);
  const buckets = Object.entries(pruned.buckets)
    .map(([key, count]) => ({ key, count, at: hourKeyToMs(key) }))
    .filter((b) => b.at > 0)
    .sort((a, b) => a.at - b.at);
  const nowAt = Date.now();
  const now = activePresenceCount(pruned, nowAt);
  const samples = pruned.samples.slice();
  const last = samples.at(-1);
  if (!last || last.count !== now || nowAt - last.at > 1_000) {
    samples.push({ at: nowAt, count: now });
  }
  return {
    ok: true,
    now,
    buckets,
    samples,
    updatedAt: pruned.updatedAt,
    source: "server",
    racing: [...rooms.values()].reduce((n, room) => n + room.clients.size, 0),
    rooms: [...rooms.values()].map((room) => ({
      room: room.name,
      players: room.clients.size,
      phase: room.phase,
      maxPlayers: room.maxPlayers,
      trackId: room.trackId || "",
      eventMode: room.eventMode || "race",
      racers: [...room.clients.values()].map((c) => {
        const pk = normalizePubkeyHex(c.pose?.pubkey || c.pubkey);
        const rawName = c.name || c.pose?.name || "RACER";
        return {
          id: c.id,
          name: pk ? resolveOnlineDisplayName(pk, rawName) : sanitizePlayerName(rawName),
          kind: (c.pose?.kind || c.kind) === "bike" ? "bike" : "car",
          pubkey: pk || undefined,
        };
      }),
    })),
    online: listOnlinePlayers(nowAt),
  };
}

/* ── Signed-in player directory + online identities ───────────── */
const PLAYERS_MAX = 500;
const PLAYERS_STALE_MS = 90 * 24 * 3_600_000;
/** sessionId → { pubkey, name, at } for signed-in heartbeats. */
const presenceIdentities = new Map();

function normalizePubkeyHex(raw) {
  const hex = String(raw ?? "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : "";
}

function sanitizePlayerName(raw) {
  const cleaned = String(raw ?? "")
    .normalize("NFKC")
    // Keep ellipsis so short-npub labels (npub1abcd…wxyz) round-trip.
    .replace(/[^\p{L}\p{N} _\-.…]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24)
    .trim();
  if (!cleaned || /^nostr racer$/i.test(cleaned)) return "RACER";
  return cleaned;
}

function isPlaceholderPlayerName(name) {
  const n = String(name || "").trim().toLowerCase();
  return !n || n === "racer" || n === "nostr racer";
}

/** Short npub / bare hex fallback — unique when two accounts share "RACER". */
function shortPubkeyLabel(pubkey) {
  const pk = normalizePubkeyHex(pubkey);
  if (!pk) return "RACER";
  try {
    const npub = nip19.npubEncode(pk);
    return `${npub.slice(0, 12)}…${npub.slice(-4)}`;
  } catch {
    return `${pk.slice(0, 12)}…`;
  }
}

/**
 * True for npub / hex short labels.
 * Dotted forms (`npub1abcd...wxyz`, unicode ellipsis) must count — otherwise
 * preferPlayerName treats them as a real username and never stores the
 * display name people actually search for.
 */
function isShortPubkeyLabel(name) {
  const n = String(name || "").trim().toLowerCase();
  const compact = n.replace(/[.\u2026\u00b7]/g, "");
  if (/^npub1[0-9a-z]+$/.test(compact) && compact.length <= 32) return true;
  if (/^[0-9a-f]{8,20}$/.test(compact) && compact !== n) return true;
  return false;
}

function isWeakPlayerName(name) {
  return isPlaceholderPlayerName(name) || isShortPubkeyLabel(name);
}

/** Prefer a real username over RACER / short-npub fallbacks. */
function preferPlayerName(prev, next) {
  const a = sanitizePlayerName(prev);
  const b = sanitizePlayerName(next);
  if (!isWeakPlayerName(b)) return b;
  if (!isWeakPlayerName(a)) return a;
  if (!isPlaceholderPlayerName(b)) return b;
  if (!isPlaceholderPlayerName(a)) return a;
  return b || a || "RACER";
}

function resolveOnlineDisplayName(pubkey, heartbeatName) {
  const pk = normalizePubkeyHex(pubkey);
  const hb = sanitizePlayerName(heartbeatName);
  const dirName = pk && playersDir.players[pk] ? sanitizePlayerName(playersDir.players[pk].name) : "";
  if (!isWeakPlayerName(hb)) return hb;
  if (dirName && !isWeakPlayerName(dirName)) return dirName;
  if (!isPlaceholderPlayerName(hb)) return hb;
  if (dirName && !isPlaceholderPlayerName(dirName)) return dirName;
  return shortPubkeyLabel(pk);
}

function emptyPlayers() {
  return { players: {} };
}

function loadPlayers() {
  try {
    if (!existsSync(PLAYERS_PATH)) return emptyPlayers();
    const raw = JSON.parse(readFileSync(PLAYERS_PATH, "utf8"));
    return normalizePlayers(raw);
  } catch {
    return emptyPlayers();
  }
}

function normalizePlayers(data) {
  const store = emptyPlayers();
  if (!data || typeof data !== "object") return store;
  const map = /** @type {{ players?: unknown }} */ (data).players;
  if (!map || typeof map !== "object") return store;
  for (const [pk, row] of Object.entries(map)) {
    const pubkey = normalizePubkeyHex(pk);
    if (!pubkey || !row || typeof row !== "object") continue;
    const r = /** @type {{ name?: unknown; lastSeen?: unknown }} */ (row);
    const lastSeen =
      typeof r.lastSeen === "number" && Number.isFinite(r.lastSeen) ? Math.round(r.lastSeen) : 0;
    if (!lastSeen) continue;
    store.players[pubkey] = { name: sanitizePlayerName(r.name), lastSeen };
  }
  return prunePlayers(store);
}

function prunePlayers(store, now = Date.now()) {
  const entries = Object.entries(store.players)
    .filter(([, row]) => now - row.lastSeen <= PLAYERS_STALE_MS)
    .sort((a, b) => b[1].lastSeen - a[1].lastSeen)
    .slice(0, PLAYERS_MAX);
  return { players: Object.fromEntries(entries) };
}

function savePlayers(store) {
  const body = prunePlayers(store);
  try {
    if (DATA_DIR !== DIR) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(PLAYERS_PATH, JSON.stringify(body, null, 2));
  } catch (err) {
    console.warn(`[players] write failed:`, PLAYERS_PATH, err?.message || err);
  }
  return body;
}

let playersDir = loadPlayers();

/** Server-mediated friend requests — no NIP-17 encrypt/sign (avoids extension permission storms). */
const FRIEND_REQUEST_MAX = 2_000;
const FRIEND_ACCEPT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function emptyFriendRequests() {
  return { pending: [], accepts: [], friendships: [], severed: [] };
}

function loadFriendRequests() {
  try {
    if (!existsSync(FRIEND_REQUESTS_PATH)) return emptyFriendRequests();
    const raw = JSON.parse(readFileSync(FRIEND_REQUESTS_PATH, "utf8"));
    return normalizeFriendRequests(raw);
  } catch {
    return emptyFriendRequests();
  }
}

function friendshipKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** Keep unfriend blocks long enough that a peer's heal-sync cannot resurrect the bond. */
const FRIEND_SEVERED_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function normalizeFriendRequests(data) {
  const store = emptyFriendRequests();
  if (!data || typeof data !== "object") return store;
  const pending = Array.isArray(data.pending) ? data.pending : [];
  const accepts = Array.isArray(data.accepts) ? data.accepts : [];
  const friendships = Array.isArray(data.friendships) ? data.friendships : [];
  const severed = Array.isArray(data.severed) ? data.severed : [];
  const now = Date.now();
  for (const row of pending) {
    if (!row || typeof row !== "object") continue;
    const from = normalizePubkeyHex(row.from);
    const to = normalizePubkeyHex(row.to);
    if (!from || !to || from === to) continue;
    store.pending.push({
      from,
      to,
      fromName: sanitizePlayerName(row.fromName),
      at: typeof row.at === "number" && Number.isFinite(row.at) ? Math.round(row.at) : now,
    });
  }
  for (const row of accepts) {
    if (!row || typeof row !== "object") continue;
    const from = normalizePubkeyHex(row.from);
    const to = normalizePubkeyHex(row.to);
    if (!from || !to || from === to) continue;
    const at = typeof row.at === "number" && Number.isFinite(row.at) ? Math.round(row.at) : now;
    if (now - at > FRIEND_ACCEPT_TTL_MS) continue;
    store.accepts.push({
      from,
      to,
      fromName: sanitizePlayerName(row.fromName),
      at,
    });
  }
  for (const row of friendships) {
    if (!row || typeof row !== "object") continue;
    const a = normalizePubkeyHex(row.a);
    const b = normalizePubkeyHex(row.b);
    if (!a || !b || a === b) continue;
    store.friendships.push({
      a,
      b,
      aName: sanitizePlayerName(row.aName),
      bName: sanitizePlayerName(row.bName),
      at: typeof row.at === "number" && Number.isFinite(row.at) ? Math.round(row.at) : now,
    });
  }
  for (const row of severed) {
    if (!row || typeof row !== "object") continue;
    const a = normalizePubkeyHex(row.a);
    const b = normalizePubkeyHex(row.b);
    if (!a || !b || a === b) continue;
    const at = typeof row.at === "number" && Number.isFinite(row.at) ? Math.round(row.at) : now;
    if (now - at > FRIEND_SEVERED_TTL_MS) continue;
    store.severed.push({ a, b, at });
  }
  const pendMap = new Map();
  for (const row of store.pending.sort((a, b) => a.at - b.at)) {
    pendMap.set(`${row.from}:${row.to}`, row);
  }
  store.pending = [...pendMap.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, FRIEND_REQUEST_MAX);
  store.accepts = store.accepts.sort((a, b) => b.at - a.at).slice(0, FRIEND_REQUEST_MAX);
  const friendMap = new Map();
  for (const row of store.friendships.sort((a, b) => a.at - b.at)) {
    friendMap.set(friendshipKey(row.a, row.b), row);
  }
  store.friendships = [...friendMap.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, FRIEND_REQUEST_MAX);
  const severMap = new Map();
  for (const row of store.severed.sort((a, b) => a.at - b.at)) {
    severMap.set(friendshipKey(row.a, row.b), row);
  }
  // Drop active friendships that are still marked severed (heal races).
  store.friendships = store.friendships.filter((r) => !severMap.has(friendshipKey(r.a, r.b)));
  store.severed = [...severMap.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, FRIEND_REQUEST_MAX);
  return store;
}

function mergeFriendRequestStores(local, remote) {
  return normalizeFriendRequests({
    pending: [...(local.pending || []), ...(remote.pending || [])],
    accepts: [...(local.accepts || []), ...(remote.accepts || [])],
    friendships: [...(local.friendships || []), ...(remote.friendships || [])],
    severed: [...(local.severed || []), ...(remote.severed || [])],
  });
}

function saveFriendRequests(store) {
  const body = normalizeFriendRequests(store);
  try {
    if (DATA_DIR !== DIR) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(FRIEND_REQUESTS_PATH, JSON.stringify(body, null, 2));
  } catch (err) {
    console.warn(`[friend-requests] write failed:`, FRIEND_REQUESTS_PATH, err?.message || err);
  }
  void mirrorFriendRequests(body);
  return body;
}

async function mirrorFriendRequests(store) {
  if (!FEEDBACK_NOSTR_SK) return;
  try {
    const body = normalizeFriendRequests(store);
    const { SimplePool } = await import("nostr-tools");
    const template = {
      kind: FEEDBACK_EVENT_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ["d", FRIENDS_D_TAG],
        ["t", FRIENDS_T_TAG],
      ],
      content: JSON.stringify(body),
    };
    const event = finalizeEvent(template, FEEDBACK_NOSTR_SK);
    const pool = new SimplePool();
    try {
      await Promise.any(pool.publish(SCORE_RELAYS, event));
    } finally {
      pool.close(SCORE_RELAYS);
    }
  } catch (err) {
    console.warn(`[friend-requests] nostr mirror failed:`, err?.message || err);
  }
}

async function hydrateFriendRequestsFromBlob() {
  if (!FEEDBACK_NOSTR_SK) return;
  try {
    const { SimplePool, getPublicKey } = await import("nostr-tools");
    const pubkey = getPublicKey(FEEDBACK_NOSTR_SK);
    const pool = new SimplePool();
    let events = [];
    try {
      events = await pool.querySync(SCORE_RELAYS, {
        kinds: [FEEDBACK_EVENT_KIND],
        authors: [pubkey],
        "#d": [FRIENDS_D_TAG],
        limit: 5,
      });
    } finally {
      pool.close(SCORE_RELAYS);
    }
    if (!events.length) {
      console.log("[friend-requests] nostr hydrate — no mirror event yet");
      return;
    }
    events.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    let remote = emptyFriendRequests();
    for (const ev of events) {
      try {
        if (!verifyEvent(ev)) continue;
        remote = normalizeFriendRequests(JSON.parse(ev.content || "{}"));
        break;
      } catch {
        /* try next */
      }
    }
    const local = loadFriendRequests();
    const merged = mergeFriendRequestStores(local, remote);
    const before =
      local.pending.length + local.accepts.length + local.friendships.length;
    const after =
      merged.pending.length + merged.accepts.length + merged.friendships.length;
    if (after === before && JSON.stringify(merged) === JSON.stringify(local)) {
      console.log(`[friend-requests] nostr hydrate — already have ${before} rows`);
      return;
    }
    friendRequestsStore = saveFriendRequests(merged);
    console.log(
      `[friend-requests] nostr hydrate — ${before} → ${friendRequestsStore.pending.length} pending · ${friendRequestsStore.friendships.length} friendships`,
    );
  } catch (err) {
    console.warn(`[friend-requests] nostr hydrate failed:`, err?.message || err);
  }
}

let friendRequestsStore = loadFriendRequests();

function isSeveredFriendship(store, a, b) {
  const key = friendshipKey(a, b);
  return (store.severed || []).some((r) => friendshipKey(r.a, r.b) === key);
}

function clearSeveredFriendship(store, a, b) {
  const pa = normalizePubkeyHex(a);
  const pb = normalizePubkeyHex(b);
  if (!pa || !pb) return store;
  const key = friendshipKey(pa, pb);
  store.severed = (store.severed || []).filter((r) => friendshipKey(r.a, r.b) !== key);
  return store;
}

function upsertFriendship(store, a, b, aName, bName, at = Date.now()) {
  const pa = normalizePubkeyHex(a);
  const pb = normalizePubkeyHex(b);
  if (!pa || !pb || pa === pb) return store;
  const key = friendshipKey(pa, pb);
  // Unfriend blocks heal-sync from resurrecting the pair until a fresh accept.
  if (isSeveredFriendship(store, pa, pb)) return store;
  store.friendships = store.friendships.filter((r) => friendshipKey(r.a, r.b) !== key);
  store.friendships.push({
    a: pa,
    b: pb,
    aName: sanitizePlayerName(aName),
    bName: sanitizePlayerName(bName),
    at,
  });
  return store;
}

/** REMOVE friend — drop the bond and block sync from putting it back. */
function severFriendship(store, a, b, at = Date.now()) {
  const pa = normalizePubkeyHex(a);
  const pb = normalizePubkeyHex(b);
  if (!pa || !pb || pa === pb) return store;
  const key = friendshipKey(pa, pb);
  store.friendships = (store.friendships || []).filter((r) => friendshipKey(r.a, r.b) !== key);
  store.pending = (store.pending || []).filter(
    (r) => !(r.from === pa && r.to === pb) && !(r.from === pb && r.to === pa),
  );
  store.accepts = (store.accepts || []).filter(
    (r) => !(r.from === pa && r.to === pb) && !(r.from === pb && r.to === pa),
  );
  store.severed = (store.severed || []).filter((r) => friendshipKey(r.a, r.b) !== key);
  store.severed.push({ a: pa, b: pb, at });
  return store;
}

function friendRequestsForPubkey(pubkey) {
  const pk = normalizePubkeyHex(pubkey);
  if (!pk) return { incoming: [], outgoing: [], accepted: [], friends: [] };
  const incoming = friendRequestsStore.pending
    .filter((r) => r.to === pk)
    .map((r) => ({ pubkey: r.from, name: r.fromName, at: r.at }));
  const outgoing = friendRequestsStore.pending
    .filter((r) => r.from === pk)
    .map((r) => ({ pubkey: r.to, name: r.fromName, at: r.at }));
  const accepted = friendRequestsStore.accepts
    .filter((r) => r.to === pk)
    .map((r) => ({ pubkey: r.from, name: r.fromName, at: r.at }));
  const friends = friendRequestsStore.friendships
    .filter((r) => r.a === pk || r.b === pk)
    .map((r) =>
      r.a === pk
        ? { pubkey: r.b, name: r.bName, at: r.at }
        : { pubkey: r.a, name: r.aName, at: r.at },
    )
    .filter((r) => r.pubkey && r.pubkey !== pk);
  return { incoming, outgoing, accepted, friends };
}

/** Targeted lobby invites — one row per recipient (never fan-out to all friends). */
function loadLobbyInvites() {
  try {
    if (!existsSync(LOBBY_INVITES_PATH)) return emptyLobbyInvites();
    return normalizeLobbyInvites(JSON.parse(readFileSync(LOBBY_INVITES_PATH, "utf8")));
  } catch {
    return emptyLobbyInvites();
  }
}

function saveLobbyInvites(store) {
  const body = normalizeLobbyInvites(store);
  try {
    if (DATA_DIR !== DIR) mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(LOBBY_INVITES_PATH, JSON.stringify(body, null, 2));
  } catch (err) {
    console.warn(`[lobby-invites] write failed:`, LOBBY_INVITES_PATH, err?.message || err);
  }
  return body;
}

let lobbyInvitesStore = loadLobbyInvites();

function lobbyInvitesForPubkey(pubkey) {
  lobbyInvitesStore = normalizeLobbyInvites(lobbyInvitesStore);
  return listLobbyInvitesForPubkey(lobbyInvitesStore, pubkey);
}

function readLobbyInboxKey(req, url) {
  const header = req.headers["x-lobby-inbox-key"];
  if (typeof header === "string" && header.trim()) return normalizeInboxKey(header);
  if (Array.isArray(header) && header[0]) return normalizeInboxKey(header[0]);
  return normalizeInboxKey(url.searchParams.get("inboxKey") || "");
}

/** Upsert directory row — keep the better display name and newest lastSeen. */
function touchPlayerDirectory(pubkey, name, now = Date.now()) {
  const pk = normalizePubkeyHex(pubkey);
  if (!pk) return;
  const prev = playersDir.players[pk];
  const cleaned = sanitizePlayerName(name);
  const next = {
    name: preferPlayerName(prev?.name, cleaned),
    lastSeen: Math.max(prev?.lastSeen || 0, now),
  };
  if (prev && prev.name === next.name && prev.lastSeen === next.lastSeen) return;
  playersDir.players[pk] = next;
  playersDir = savePlayers(playersDir);
}

/** Anyone who posted a verified board time is findable (even if offline). */
function seedPlayersFromLeaderboard() {
  try {
    const store = loadStore();
    const now = Date.now();
    for (const tid of Object.keys(store)) {
      const entries = store[tid];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const pk = normalizePubkeyHex(entry?.pubkey);
        if (!pk) continue;
        const prev = playersDir.players[pk];
        // First sighting: stamp "now" so 90-day prune doesn't drop old race times.
        // Later: refresh name only, keep existing lastSeen.
        touchPlayerDirectory(pk, entry.name || "RACER", prev?.lastSeen || now);
      }
    }
  } catch (err) {
    console.warn(`[players] leaderboard seed failed:`, err?.message || err);
  }
}

let playersSeededFromBoard = false;
function ensurePlayersSeeded() {
  // Always upsert board racers into the directory (cheap) so Find stays populated
  // after redeploys / partial player writes.
  seedPlayersFromLeaderboard();
  playersSeededFromBoard = true;
}

function reseedPlayersFromLeaderboard() {
  playersSeededFromBoard = false;
  ensurePlayersSeeded();
}

function listOnlinePlayers(now = Date.now()) {
  /** @type {Map<string, { pubkey: string; name: string; at: number }>} */
  const byPk = new Map();
  for (const [sessionId, at] of Object.entries(presence.sessions || {})) {
    if (now - at > PRESENCE_STALE_MS) continue;
    const id = presenceIdentities.get(sessionId);
    if (!id?.pubkey) continue;
    const prev = byPk.get(id.pubkey);
    if (!prev || id.at >= prev.at) {
      byPk.set(id.pubkey, {
        pubkey: id.pubkey,
        name: resolveOnlineDisplayName(id.pubkey, id.name),
        at: Math.max(at, id.at),
      });
    }
  }
  return [...byPk.values()].sort((a, b) => a.name.localeCompare(b.name) || a.pubkey.localeCompare(b.pubkey));
}

function queryToPubkeyHint(query) {
  const q = String(query ?? "").trim();
  if (!q) return "";
  if (/^[0-9a-f]{8,64}$/i.test(q)) return q.toLowerCase();
  if (/^npub1[0-9a-z]+$/i.test(q)) {
    try {
      const decoded = nip19.decode(q);
      if (decoded.type === "npub" && typeof decoded.data === "string") {
        return decoded.data.toLowerCase();
      }
    } catch {
      /* ignore */
    }
  }
  return "";
}

function searchPlayers(query) {
  const raw = String(query ?? "")
    .normalize("NFKC")
    .trim()
    .slice(0, 64);
  const q = raw.toLowerCase();
  const pkHint = queryToPubkeyHint(raw);
  const rows = Object.entries(playersDir.players).map(([pubkey, row]) => ({
    pubkey,
    name: row.name,
    lastSeen: row.lastSeen,
  }));
  // Always fold currently-online racers into the searchable set.
  for (const online of listOnlinePlayers()) {
    if (rows.some((r) => r.pubkey === online.pubkey)) continue;
    rows.push({ pubkey: online.pubkey, name: online.name, lastSeen: online.at || Date.now() });
  }
  const compact = (value) => String(value || "").toLowerCase().replace(/[.\u2026\u00b7]/g, "");
  const qCompact = compact(q);
  const match = (r) => {
    if (!q) return true;
    if (r.name.toLowerCase().includes(q) || (qCompact && compact(r.name).includes(qCompact))) return true;
    if (pkHint && (r.pubkey === pkHint || r.pubkey.startsWith(pkHint) || r.pubkey.includes(pkHint))) {
      return true;
    }
    return r.pubkey.startsWith(q) || r.pubkey.includes(q);
  };
  if (!q) {
    return rows.sort((a, b) => b.lastSeen - a.lastSeen).slice(0, 40);
  }
  return rows
    .filter(match)
    .sort((a, b) => {
      const an = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bn = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      if (an !== bn) return an - bn;
      return b.lastSeen - a.lastSeen;
    })
    .slice(0, 40);
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, X-Lobby-Inbox-Key",
  );
  res.setHeader("Access-Control-Max-Age", "86400");
}

/* ── Abuse guards ─────────────────────────────────────────────── */
/** Per-IP sliding-window rate limiter (in-memory; per-endpoint limits below). */
const rateBuckets = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now > b.resetAt) {
    b = { count: 0, resetAt: now + windowMs };
    rateBuckets.set(key, b);
  }
  b.count += 1;
  return b.count <= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets) if (now > b.resetAt) rateBuckets.delete(k);
}, 60_000).unref();

function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown")
    .split(",")[0]
    .trim();
}

function tooMany(res, req, bucket, limit, windowMs) {
  if (rateLimit(`${bucket}:${clientIp(req)}`, limit, windowMs)) return false;
  res.writeHead(429, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: false, error: "rate limited — slow down" }));
  return true;
}

/** Read a request body with a hard size cap; null when exceeded. */
async function readBody(req, limitBytes) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > limitBytes) return null;
  }
  return body;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

/** @param {import('node:http').ServerResponse} res @param {string} filePath */
function sendStaticFile(res, filePath) {
  try {
    const data = readFileSync(filePath);
    const type = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=60" });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

/** Serve Vite `dist` (under STATIC_BASE when set, else from `/`). */
function tryServeStatic(urlPath, res) {
  if (!DIST_DIR) {
    console.warn("[static] dist/ missing — run npm run build before start");
    return false;
  }
  let path = urlPath.split("?")[0] || "/";
  if (STATIC_BASE) {
    if (path === STATIC_BASE || path.startsWith(`${STATIC_BASE}/`)) {
      path = path.slice(STATIC_BASE.length) || "/";
    } else if (path === "/" || path === "") {
      res.writeHead(302, { Location: `${STATIC_BASE}/` });
      res.end();
      return true;
    } else {
      return false;
    }
  }
  if (path === "/" || path.endsWith("/")) path = `${path.replace(/\/$/, "")}/index.html`;
  const rel = normalize(path).replace(/^(\.\.(\/|\\|$))+/, "").replace(/^\//, "");
  const filePath = join(DIST_DIR, rel || "index.html");
  if (!filePath.startsWith(DIST_DIR)) return false;
  if (existsSync(filePath) && statSync(filePath).isFile()) {
    return sendStaticFile(res, filePath);
  }
  // SPA fallback for client routes
  const index = join(DIST_DIR, "index.html");
  if (existsSync(index) && !rel.includes(".")) return sendStaticFile(res, index);
  return false;
}

/** @param {import('ws').WebSocket} ws @param {object} msg */
function send(ws, msg) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

/** @param {Room} room */
function roomPlayers(room) {
  return [...room.clients.values()].map((c) => c.pose);
}

function wreckRadius(room) {
  // Generous vs client collision (cars ~3.4m) so grinding a wreck still counts.
  return room.kind === "bike" ? 4.0 : 5.5;
}

/** @param {Room} room */
function clearWrecks(room) {
  room.wreckedIds = new Set();
  room.fireContactMs = new Map();
  room.fireContactLast = new Map();
  room.allWreckResetAt = 0;
}

/** @param {string | undefined | null} raw @param {boolean} [allowBattle] */
function normalizeRaceMode(raw, allowBattle = false) {
  const m = String(raw ?? "").toLowerCase();
  if (allowBattle && m === "battle") return "battle";
  return "race";
}

/** Wire mode for lobby/UI — battle | race. */
function wireRaceMode(room) {
  return room.eventMode === "battle" ? "battle" : "race";
}

/**
 * Shared race-end path for the finish line.
 * @param {Room} room
 * @param {Client} client
 * @param {number} timeMs
 */
function declareRaceWinner(room, client, timeMs) {
  if (room.phase !== "racing" || room.winnerId) return;
  const ms = Math.max(1_000, Math.min(3_600_000, Math.round(Number(timeMs) || 0)));
  room.winnerId = client.id;
  room.phase = "finished";
  if (room.isEvent) {
    if (room.eventMode === "battle") {
      finalizeBattleClaimable(room);
      room.battleClaimDeadline = Date.now() + BATTLE_CLAIM_ABANDON_MS;
    }
    const info = eventInfo(room);
    broadcast(room, {
      t: "raceResult",
      winnerId: client.id,
      winnerName: client.name,
      timeMs: ms,
      trackOptions: [],
      voteEndsAt: 0,
      event: info,
    });
    void (async () => {
      try {
        if (room.eventMode === "battle") await collectBattleLeftover(room);
        const perSend = Math.max(0, await payments.sendFeeSats(room.potId).catch(() => 0));
        if (rooms.get(room.name) !== room || room.phase !== "finished") return;
        const next = eventInfo(room);
        if (!next) return;
        if (room.eventMode === "battle") {
          const claimers =
            [...(room.battleClaimable?.values() || [])].filter((s) => s > 0).length || 1;
          next.potFeeSats = perSend * 2 * claimers;
        } else {
          next.potFeeSats = perSend * 2;
        }
        broadcast(room, { t: "eventUpdate", event: next });
      } catch (err) {
        console.warn(`[event] post-finish leftover/fee:`, err?.message || err);
      }
    })();
    potLog(
      room,
      "info",
      room.eventMode === "battle"
        ? `finished · ${client.name} crossed first · battle claimable locked · pot ${room.potSats} sats`
        : `finished · ${client.name} won · accounted ${room.potSats} sats`,
    );
    console.log(`[event] ${room.name} won by ${client.name} — pot ${room.potSats} sats (${room.eventMode})`);
    return;
  }
  room.voteOptions = shuffledVoteTracks();
  room.votes.clear();
  room.voteOrder = 0;
  room.voteEndsAt = Date.now() + MAP_VOTE_MS;
  broadcast(room, {
    t: "raceResult",
    winnerId: client.id,
    winnerName: client.name,
    timeMs: ms,
    trackOptions: room.voteOptions,
    voteEndsAt: room.voteEndsAt,
  });
  console.log(`[finish] ${room.name} won by ${client.name} in ${ms}ms`);
  roomActivity(room, "race-finish", `finished · ${client.name} won · ${ms}ms`, {
    player: client.name,
    playerId: client.id,
  });
  broadcastVoteState(room);
  setTimeout(() => resolveMapVote(room), MAP_VOTE_MS);
}

/** @param {Room} room @param {string} id */
function pruneFireContact(room, id) {
  const contact = room.fireContactMs;
  if (!contact) return;
  for (const key of [...contact.keys()]) {
    if (key.startsWith(`${id}\t`) || key.endsWith(`\t${id}`)) contact.delete(key);
  }
}

/** Next free battle cube id in this room (drops append after the start layout). */
function nextBattleCubeId(room) {
  let max = -1;
  for (const id of room.battleCubes?.keys() || []) {
    if (id > max) max = id;
  }
  return max + 1;
}

/**
 * Battle Mode: zero a wrecked racer's unclaimed haul and respawn it as item
 * cubes for others. Keeps pot invariant (earnings + untaken cube sats = pot).
 * @param {Room} room
 * @param {Client} client
 */
function dropBattleHaulOnWreck(room, client) {
  if (!room.isEvent || room.eventMode !== "battle") return;
  if (room.phase !== "racing" || room.winnerId) return;
  // Claim is post-race; if somehow already claimed, do not re-mint those sats.
  if (room.battleClaimedIds?.has(client.id)) return;

  const haul = Math.max(0, Math.round(room.battleEarnings?.get(client.id) || 0));
  if (haul <= 0) return;

  room.battleEarnings.set(client.id, 0);
  const startId = nextBattleCubeId(room);
  const seed = `${room.potId || room.name}:${client.id}:${startId}:${haul}`;
  const cubes = buildDroppedBattleCubes(
    room.trackId,
    haul,
    client.pose.x,
    client.pose.z,
    seed,
    startId,
  );
  room.battleCubes ??= new Map();
  for (const c of cubes) {
    room.battleCubes.set(c.id, { ...c, takenBy: "" });
  }

  /** @type {Record<string, number>} */
  const battleEarnings = {};
  for (const [id, sats] of room.battleEarnings) battleEarnings[id] = sats;

  broadcast(room, {
    t: "cubesDropped",
    fromId: client.id,
    fromName: client.name,
    haulSats: haul,
    cubes,
    battleEarnings,
  });
  broadcast(room, { t: "notice", text: `${client.name} dropped ${haul} sats` });
  potLog(room, "info", `battle haul drop · ${client.name} · ${haul} sats → ${cubes.length} cubes`);
  console.log(`[battle] ${room.name} ${client.name} dropped ${haul} sats (${cubes.length} cubes)`);
}

/**
 * Move an unclaimed battle share into leftover → tip wallet.
 * Used on disconnect after finish and on claim-deadline expiry.
 * @param {Room} room
 * @param {string} clientId
 * @param {string} reason
 */
function abandonBattleClaimShare(room, clientId, reason) {
  if (!room?.isEvent || room.eventMode !== "battle") return 0;
  if (room.phase !== "finished") return 0;
  if (room.battleClaimedIds?.has(clientId)) return 0;
  const sats = Math.max(0, Math.round(room.battleClaimable?.get(clientId) || 0));
  if (sats <= 0) {
    room.battleClaimable?.delete(clientId);
    room.battleClaimTips?.delete(clientId);
    return 0;
  }
  room.battleClaimable.delete(clientId);
  room.battleClaimTips?.delete(clientId);
  room.battleLeftoverSats = Math.max(0, Math.round(room.battleLeftoverSats || 0)) + sats;
  room.battleLeftoverCollected = false;
  potLog(room, "info", `battle share abandoned · ${clientId} · ${sats} sats → tip (${reason})`);
  console.log(`[battle] ${room.name} abandoned ${sats} sats from ${clientId} (${reason})`);
  return sats;
}

/** Sweep every unclaimed battle share into leftover (room empty / deadline). */
function abandonAllUnclaimedBattleShares(room, reason) {
  if (!room?.isEvent || room.eventMode !== "battle" || room.phase !== "finished") return 0;
  let total = 0;
  for (const id of [...(room.battleClaimable?.keys() || [])]) {
    total += abandonBattleClaimShare(room, id, reason);
  }
  return total;
}

/**
 * Refund a paid lobby buy-in as a Cashu token to the leaving player.
 * Prefer refund over stranding sats when the race has not started.
 * @param {Room} room
 * @param {Client} client
 * @param {import('ws').WebSocket} ws
 * @param {BuyIn} buyIn
 */
async function refundLobbyBuyIn(room, client, ws, buyIn) {
  const wanted = Math.max(0, Math.round(buyIn.netSats ?? room.buyInSats) || 0);
  if (wanted <= 0) {
    send(ws, { t: "buyInRefund", ok: true, sats: 0, mock: payments.mock });
    return;
  }
  try {
    const perSendFee = Math.max(0, await payments.sendFeeSats(room.potId).catch(() => 0));
    const bal = await Promise.resolve()
      .then(() => payments.potBalanceSats?.(room.potId))
      .then((v) => (Number.isFinite(v) ? v : 0))
      .catch(() => 0);
    const refundSats = Math.max(0, Math.min(wanted, bal - perSendFee));
    if (refundSats <= 0) {
      potLog(room, "error", `buy-in refund failed for ${client.name}: pot empty (${bal})`);
      send(ws, {
        t: "buyInRefund",
        ok: false,
        error: "could not refund — pot empty",
        mock: payments.mock,
      });
      return;
    }
    const { token } = await payments.sendToken(refundSats, {
      includeFees: true,
      potId: room.potId,
    });
    potLog(room, "info", `buy-in refund · ${client.name} · ${refundSats} sats`);
    console.log(`[event] ${room.name} refunded ${refundSats} sats to ${client.name}`);
    const delivered = send(ws, {
      t: "buyInRefund",
      ok: true,
      token,
      sats: refundSats,
      mock: payments.mock,
    });
    if (!delivered) {
      console.error(
        `[event] EMERGENCY buy-in refund token for ${client.name} (ws closed) — redeem once:`,
        token,
      );
      potLog(
        room,
        "warn",
        `buy-in refund token undelivered · ${client.name} · ${refundSats} sats (see server log)`,
      );
      appendActivity({
        type: "payment",
        kind: "payment-failed",
        detail: `Buy-in refund undelivered · ${room.name} · ${client.name} · ${refundSats} sats — check server log`,
        level: "error",
        ok: false,
        room: room.name,
        player: client.name,
      });
    }
  } catch (err) {
    potLog(
      room,
      "error",
      `buy-in refund failed for ${client.name}: ${String(err?.message || err).slice(0, 160)}`,
    );
    send(ws, {
      t: "buyInRefund",
      ok: false,
      error: String(err?.message || err).slice(0, 140),
      mock: payments.mock,
    });
  }
}

/**
 * Remove a client from their room — refunds, battle haul drop, abandoned claims.
 * Safe to call from explicit `leave` or socket close (idempotent via clients.delete).
 * @param {Room} room
 * @param {Client} client
 * @param {import('ws').WebSocket} ws
 */
async function removeClientFromRoom(room, client, ws) {
  if (!room.clients.has(client.id)) return;

  const buyIn = room.buyIns.get(client.id);
  const refundPaidLobby =
    room.isEvent && room.phase === "lobby" && !!buyIn?.paidAt && (buyIn.netSats ?? room.buyInSats) > 0;

  // Mid-race battle: spill haul as cubes so sats aren't locked to a ghost.
  if (room.isEvent && room.eventMode === "battle" && room.phase === "racing" && !room.winnerId) {
    dropBattleHaulOnWreck(room, client);
  }

  // Post-finish battle: unclaimed share → developer leftover (not stranded).
  if (room.isEvent && room.eventMode === "battle" && room.phase === "finished") {
    const abandoned = abandonBattleClaimShare(room, client.id, "disconnect");
    if (abandoned > 0) void collectBattleLeftover(room);
  }

  room.clients.delete(client.id);
  room.votes.delete(client.id);
  room.buyIns.delete(client.id);
  room.wreckedIds?.delete(client.id);
  pruneFireContact(room, client.id);
  console.log(`[leave] ${client.name}`);

  if (refundPaidLobby && buyIn && beginLobbyBuyInRefund(buyIn)) {
    await refundLobbyBuyIn(room, client, ws, buyIn);
  }

  const hostLeft = room.hostId === client.id;

  if (room.clients.size === 0) {
    if (room.isEvent && room.eventMode === "battle" && room.phase === "finished") {
      abandonAllUnclaimedBattleShares(room, "room-empty");
      await collectBattleLeftover(room).catch(() => {});
    }
    potLog(room, "info", "last player left — room closed (pot file kept)");
    roomActivity(room, "room-closed", `room closed · last player ${client.name} left`, {
      player: client.name,
      playerId: client.id,
    });
    closeSpectators(room, "room closed");
    rooms.delete(client.room);
  } else if (hostLeft) {
    const reason = "The host left — room closed";
    if (room.isEvent && room.phase === "lobby") {
      // Late LN/Cashu can markBuyInPaid during earlier refund awaits. Drain until
      // a full wave finds nobody new — otherwise skipped unpaid guests strand sats.
      room.hostLobbyClosing = true;
      room.lobbyTeardownRefundTail = Promise.resolve();
      const queuePendingLobbyRefunds = () => {
        for (const { client: other, buyIn: paid } of listPendingLobbyRefunds(
          room.clients.values(),
          room.buyIns,
          room.buyInSats,
        )) {
          if (!beginLobbyBuyInRefund(paid)) continue;
          room.lobbyTeardownRefundTail = room.lobbyTeardownRefundTail.then(() =>
            refundLobbyBuyIn(room, other, other.ws, paid).catch(() => {}),
          );
        }
      };
      queuePendingLobbyRefunds();
      for (let wave = 0; wave < 8; wave++) {
        const snap = room.lobbyTeardownRefundTail;
        await snap;
        queuePendingLobbyRefunds();
        if (room.lobbyTeardownRefundTail === snap) break;
      }
      await room.lobbyTeardownRefundTail;
    }
    roomActivity(room, "room-closed", `room closed · host ${client.name} left`, {
      player: client.name,
      playerId: client.id,
    });
    for (const other of [...room.clients.values()]) {
      try {
        send(other.ws, { t: "closed", reason });
        other.ws.close();
      } catch {
        /* already gone */
      }
    }
    room.clients.clear();
    closeSpectators(room, reason);
    rooms.delete(client.room);
  } else {
    if (room.hostId === client.id) {
      room.hostId = room.clients.keys().next().value;
    }
    broadcast(room, { t: "leave", id: client.id, hostId: room.hostId });
    broadcast(room, { t: "notice", text: `${client.name} left` });
    if (room.phase === "lobby") broadcast(room, lobbySnapshot(room));
    if (room.phase === "finished") {
      broadcastVoteState(room);
      if (room.isEvent) {
        const info = eventInfo(room);
        if (info) broadcast(room, { t: "eventUpdate", event: info });
      }
    }
    if (room.phase === "racing") {
      scheduleAllWreckReset(room);
    }
  }
}

/**
 * Freeze a racer as a burning wreck. Does not reset the field (no chain reaction).
 * @param {Room} room
 * @param {Client} client
 * @param {"crash" | "contact"} how
 */
function markWrecked(room, client, how) {
  room.wreckedIds ??= new Set();
  room.fireContactMs ??= new Map();
  if (room.wreckedIds.has(client.id)) return false;
  room.wreckedIds.add(client.id);
  client.pose.s = 0;
  pruneFireContact(room, client.id);
  const text =
    how === "contact" ? `${client.name} caught fire` : `${client.name} crashed — on fire`;
  broadcast(room, { t: "wrecked", id: client.id, name: client.name });
  broadcast(room, { t: "notice", text });
  // Battle: spill unclaimed haul back onto the map for others.
  dropBattleHaulOnWreck(room, client);
  console.log(`[wreck] ${room.name} ${client.name} (${how})`);
  scheduleAllWreckReset(room);
  return true;
}

function allClientsWrecked(room) {
  if (!room.clients.size) return false;
  room.wreckedIds ??= new Set();
  for (const c of room.clients.values()) {
    if (!room.wreckedIds.has(c.id)) return false;
  }
  return true;
}

/** @param {Room} room */
function scheduleAllWreckReset(room) {
  if (room.phase !== "racing" || room.winnerId) {
    room.allWreckResetAt = 0;
    return;
  }
  if (!allClientsWrecked(room)) {
    room.allWreckResetAt = 0;
    return;
  }
  if (room.allWreckResetAt) return;
  room.allWreckResetAt = Date.now() + ALL_WRECK_RESET_DELAY_MS;
  broadcast(room, { t: "notice", text: "Everyone is on fire — restarting" });
  console.log(`[wreck] ${room.name} all on fire — reset in ${ALL_WRECK_RESET_DELAY_MS}ms`);
}

/** @param {Room} room */
function runFieldReset(room) {
  room.allWreckResetAt = 0;
  if (room.phase !== "racing" || room.winnerId) return;
  clearWrecks(room);
  for (const c of room.clients.values()) {
    c.pose.s = 0;
    c.pose.lap = 1;
    c.pose.g = "1";
  }
  broadcast(room, { t: "fieldReset", reason: "allWrecked" });
  console.log(`[wreck] ${room.name} field reset`);
}

/** Overlap a burning wreck for 3s → ignite. @param {Room} room @param {number} dtMs */
function tickWreckFire(room, dtMs) {
  const wrecked = room.wreckedIds;
  if (!wrecked || wrecked.size === 0 || room.phase !== "racing") return;
  room.fireContactMs ??= new Map();
  room.fireContactLast ??= new Map();
  const now = Date.now();
  const r2 = wreckRadius(room) ** 2;
  /** @type {Client[]} */
  const ignite = [];
  for (const alive of room.clients.values()) {
    if (wrecked.has(alive.id)) continue;
    for (const wid of wrecked) {
      const wreck = room.clients.get(wid);
      if (!wreck) continue;
      const dx = alive.pose.x - wreck.pose.x;
      const dz = alive.pose.z - wreck.pose.z;
      const key = `${alive.id}\t${wid}`;
      if (dx * dx + dz * dz <= r2) {
        const next = (room.fireContactMs.get(key) || 0) + dtMs;
        room.fireContactMs.set(key, next);
        room.fireContactLast.set(key, now);
        if (next >= WRECK_IGNITE_MS) ignite.push(alive);
      } else {
        const last = room.fireContactLast.get(key) || 0;
        if (now - last > WRECK_CONTACT_GRACE_MS) {
          room.fireContactMs.delete(key);
          room.fireContactLast.delete(key);
        }
      }
    }
  }
  for (const c of ignite) markWrecked(room, c, "contact");
}


/**
 * Compact binary racing state for any lobby size (2–6).
 * Layout: u8 type | f64 at | u8 count | count × (8-byte id | 4×f32 xzh s | u8 gear | u8 lap | u8 flags)
 * flags bit0 = wrecked (on fire).
 * @param {Pose[]} players
 * @param {number} at
 * @param {Set<string>} [wreckedIds]
 */
function encodeStateBinary(players, at, wreckedIds) {
  const n = Math.min(MAX_PLAYERS, players.length);
  const buf = Buffer.allocUnsafe(10 + n * 27);
  let o = 0;
  buf.writeUInt8(STATE_BIN_TYPE, o++);
  buf.writeDoubleLE(at, o);
  o += 8;
  buf.writeUInt8(n, o++);
  for (let i = 0; i < n; i++) {
    const p = players[i];
    const id = String(p.id || "").slice(0, 8);
    buf.fill(0, o, o + 8);
    buf.write(id, o, "ascii");
    o += 8;
    buf.writeFloatLE(+p.x || 0, o);
    o += 4;
    buf.writeFloatLE(+p.z || 0, o);
    o += 4;
    buf.writeFloatLE(+p.h || 0, o);
    o += 4;
    buf.writeFloatLE(+p.s || 0, o);
    o += 4;
    buf.writeUInt8(String(p.g || "1").charCodeAt(0) & 0xff, o++);
    buf.writeUInt8(Math.max(1, Math.min(99, p.lap | 0)), o++);
    buf.writeUInt8(wreckedIds?.has(p.id) ? 1 : 0, o++);
  }
  return buf.subarray(0, o);
}

/** @param {Room} room @param {object} msg @param {string} [except] */
function broadcast(room, msg, except) {
  const raw = JSON.stringify(msg);
  for (const c of room.clients.values()) {
    if (except && c.id === except) continue;
    if (c.ws.readyState === 1) c.ws.send(raw);
  }
  for (const s of room.spectators?.values?.() ?? []) {
    if (except && s.id === except) continue;
    if (s.ws.readyState === 1) s.ws.send(raw);
  }
}

/** Send binary/JSON to every live spectator in a room. */
function broadcastSpectators(room, data) {
  if (!room.spectators?.size) return;
  for (const s of room.spectators.values()) {
    if (s.ws.readyState === 1) s.ws.send(data);
  }
}

function closeSpectators(room, reason = "room closed") {
  if (!room.spectators?.size) return;
  for (const s of [...room.spectators.values()]) {
    try {
      send(s.ws, { t: "error", message: reason });
      s.ws.close();
    } catch {
      /* ignore */
    }
  }
  room.spectators.clear();
}

/**
 * DEV-only live spectate — join a room without a player slot / password.
 * Requires a fresh signed DEV_PUBKEY auth event (same as the tips dashboard).
 */
function admitSpectator(ws, msg) {
  try {
    verifyDevEvent(msg.event);
  } catch (err) {
    const message = String(err?.message || err).slice(0, 120);
    send(ws, { t: "error", message });
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    return null;
  }
  const roomName = sanitizeRoomName(msg.room);
  const room = rooms.get(roomName);
  if (!room || room.clients.size === 0) {
    send(ws, { t: "error", message: "room not found" });
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    return null;
  }
  if (!room.spectators) room.spectators = new Map();
  const id = randomUUID().slice(0, 8);
  let targetId = typeof msg.targetId === "string" ? msg.targetId.trim() : "";
  if (targetId && !room.clients.has(targetId)) {
    // Fall back to name match from the live feed.
    const byName = [...room.clients.values()].find(
      (c) => c.name.toLowerCase() === targetId.toLowerCase(),
    );
    targetId = byName?.id || "";
  }
  if (!targetId) {
    targetId = room.clients.keys().next().value || "";
  }
  const spectator = { id, name: "DEV", room: roomName, ws, targetId };
  room.spectators.set(id, spectator);

  const players = roomPlayers(room);
  const you = players.find((p) => p.id === targetId) || players[0] || {
    id,
    name: "DEV",
    color: 0xff3b2e,
    accent: 0xff3b2e,
    x: 0,
    z: 0,
    h: 0,
    s: 0,
    g: "N",
    lap: 1,
    kind: room.kind === "bike" ? "bike" : "car",
  };

  send(ws, {
    t: "welcome",
    spectator: true,
    spectateTargetId: targetId,
    id,
    room: roomName,
    players,
    you,
    hostId: room.hostId,
    trackId: room.trackId,
    kind: room.kind,
    weather: room.weather,
    maxPlayers: room.maxPlayers,
    phase: room.phase,
    raceMode: room.eventMode || "race",
    event: eventInfo(room),
    battleCubes:
      room.eventMode === "battle" && room.phase === "racing"
        ? [...room.battleCubes.values()].map((c) => ({
            id: c.id,
            x: c.x,
            z: c.z,
            sats: c.sats,
            tier: c.tier,
            takenBy: c.takenBy || "",
          }))
        : undefined,
  });

  // Mid-race: tell the spectator the race is already going (client skips lobby).
  if (room.phase === "racing" || room.phase === "finished" || room.phase === "starting") {
    send(ws, {
      t: "start",
      at: room.raceStartedAt || Date.now(),
      trackId: room.trackId,
      kind: room.kind,
      weather: room.weather,
      battleCubes:
        room.eventMode === "battle"
          ? [...room.battleCubes.values()]
              .filter((c) => !c.takenBy)
              .map((c) => ({
                id: c.id,
                x: c.x,
                z: c.z,
                sats: c.sats,
                tier: c.tier,
              }))
          : undefined,
    });
    // Immediate pose snapshot so chase-cam has cars before the next 30Hz tick.
    if (room.clients.size > 0 && ws.readyState === 1) {
      ws.send(encodeStateBinary(roomPlayers(room), Date.now(), room.wreckedIds));
    }
  }

  console.log(`[spectate] DEV → ${roomName} target=${targetId || "—"} (${room.clients.size}p · ${room.phase})`);
  return spectator;
}

function shuffledVoteTracks() {
  const options = [...TRACK_IDS];
  for (let i = options.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [options[i], options[j]] = [options[j], options[i]];
  }
  return options;
}

/** @param {Room} room */
function broadcastVoteState(room) {
  const votes = Object.fromEntries(room.voteOptions.map((id) => [id, 0]));
  for (const vote of room.votes.values()) {
    if (vote.trackId in votes) votes[vote.trackId] += 1;
  }
  broadcast(room, {
    t: "voteUpdate",
    votes,
    received: room.votes.size,
    total: room.clients.size,
  });
}

/** Select highest votes; equal counts go to the map that received its first vote first. */
function resolveMapVote(room) {
  if (room.phase !== "finished" || room.clients.size === 0) return;
  const ranked = room.voteOptions.map((trackId, optionIndex) => {
    let count = 0;
    let firstOrder = Infinity;
    for (const vote of room.votes.values()) {
      if (vote.trackId !== trackId) continue;
      count += 1;
      firstOrder = Math.min(firstOrder, vote.order);
    }
    return { trackId, count, firstOrder, optionIndex };
  });
  ranked.sort(
    (a, b) =>
      b.count - a.count ||
      a.firstOrder - b.firstOrder ||
      a.optionIndex - b.optionIndex,
  );
  const selected = ranked[0]?.trackId;
  if (!selected) return;

  room.phase = "starting";
  room.trackId = selected;
  broadcast(room, { t: "voteResult", trackId: selected });

  setTimeout(() => {
    if (rooms.get(room.name) !== room || room.phase !== "starting") {
      console.log(`[next-skip] ${room.name} exists=${rooms.get(room.name) === room} phase=${room.phase} clients=${room.clients.size}`);
      return;
    }
    room.phase = "racing";
    room.winnerId = "";
    room.voteOptions = [];
    room.votes.clear();
    room.voteOrder = 0;
    room.voteEndsAt = 0;
    for (const client of room.clients.values()) {
      client.pose.s = 0;
      client.pose.g = "1";
      client.pose.lap = 1;
      client.lastPoseAt = 0;
    }
    const at = Date.now() + 250;
    broadcast(room, { t: "start", at, trackId: room.trackId, kind: room.kind, weather: room.weather });
    console.log(`[next] ${room.name} → ${room.trackId} ${room.weather} (${room.clients.size}p)`);
    roomActivity(room, "race-start", `next race · ${room.trackId} · ${room.clients.size}p`);
  }, 1800);
}

/** @param {Room} room */
function pickColor(room) {
  const used = new Set([...room.clients.values()].map((c) => c.color));
  return PLAYER_COLORS.find((c) => !used.has(c)) ?? PLAYER_COLORS[(Math.random() * PLAYER_COLORS.length) | 0];
}

/** @param {Room} room */
function lobbySnapshot(room) {
  return {
    t: "lobby",
    players: roomPlayers(room),
    trackId: room.trackId,
    kind: room.kind,
    weather: room.weather || "dry",
    hostId: room.hostId,
    maxPlayers: room.maxPlayers,
    event: eventInfo(room),
    raceMode: wireRaceMode(room),
  };
}

/** @param {Room} room — Event Mode state for lobby/UI, or null for normal rooms. */
function eventInfo(room) {
  if (!room.isEvent) return null;
  const paidIds = [];
  for (const [id, b] of room.buyIns) if (b.paidAt > 0) paidIds.push(id);
  /** @type {Record<string, number>} */
  const battleEarnings = {};
  for (const [id, sats] of room.battleEarnings || []) battleEarnings[id] = sats;
  /** @type {Record<string, number>} */
  const battleClaimable = {};
  for (const [id, sats] of room.battleClaimable || []) battleClaimable[id] = sats;
  return {
    buyInSats: room.buyInSats,
    feeSats: room.buyInFeeSats || 0,
    paidIds,
    potSats: room.potSats,
    mock: payments.mock,
    mode: wireRaceMode(room),
    battleEarnings,
    battleClaimable,
    battleClaimedIds: [...(room.battleClaimedIds || [])],
  };
}

function normalizeEventMode(raw) {
  return normalizeRaceMode(raw, true);
}

/**
 * Lock Battle claimable shares after someone finishes 1st (full race — typically
 * 3 laps). Called only from the finish handler once `winnerId` is set, never mid-race.
 *
 * Pot invariant (see shared/battleCubes.mjs):
 *   sum(all cube sats) === potSats at race start
 *   collected + leftover === potSats at finish
 * Each racer claims their collected cube sats; uncollected cube sats (+ any pot
 * accounting gap) go to the developer tip wallet via collectBattleLeftover.
 * Roulette UI is display-only.
 */
function finalizeBattleClaimable(room) {
  room.battleClaimable = new Map();
  let collected = 0;
  for (const [id, sats] of room.battleEarnings || []) {
    const n = Math.max(0, Math.round(sats) || 0);
    if (n > 0) room.battleClaimable.set(id, n);
    collected += n;
  }
  // Source of truth for leftover: cubes still untaken at the finish line.
  let leftover = 0;
  for (const cube of room.battleCubes?.values() || []) {
    if (cube.takenBy) continue;
    leftover += Math.max(0, Math.round(cube.sats) || 0);
  }
  // Seal any pot/accounting drift so the full pot is always distributed.
  const accountingGap = Math.max(0, Math.round(room.potSats || 0) - collected - leftover);
  leftover += accountingGap;
  room.battleLeftoverSats = leftover;
  room.battleLeftoverCollected = leftover <= 0;
  room.battleLeftoverToken = "";
  if (leftover > 0) {
    potLog(room, "info", `battle leftover ${leftover} sats → developer tip wallet`);
  }
}

/**
 * Move uncollected battle cube sats into the tip wallet (same path as claim tips).
 * Idempotent — safe from finish and again on claim if the first attempt failed.
 */
async function collectBattleLeftover(room) {
  if (!room?.isEvent || room.eventMode !== "battle") return;
  if (room.battleLeftoverCollected) return;
  const wanted = Math.max(0, Math.round(room.battleLeftoverSats) || 0);
  if (wanted <= 0) {
    room.battleLeftoverCollected = true;
    return;
  }

  // Retry a prior tip-wallet receive that left a bearer token.
  if (room.battleLeftoverToken) {
    try {
      const net = await payments.receiveTipToken(room.battleLeftoverToken, wanted);
      const tipSats = Number.isFinite(net) && net > 0 ? net : wanted;
      room.battleLeftoverSats = tipSats;
      room.battleLeftoverCollected = true;
      room.battleLeftoverToken = "";
      potLog(room, "info", `battle leftover tip-wallet receive ok · ${tipSats} sats`);
      return;
    } catch (err) {
      console.warn(`[event] battle leftover tip token collect failed:`, err?.message || err);
      potLog(
        room,
        "warn",
        `battle leftover tip token collect failed: ${String(err?.message || err).slice(0, 160)}`,
      );
      // Fall through — try a fresh collectTip if the token is dead.
    }
  }

  const balanceNow = async () =>
    Promise.resolve()
      .then(() => payments.potBalanceSats?.(room.potId))
      .then((v) => (Number.isFinite(v) ? v : 0))
      .catch(() => 0);

  // Leave unclaimed player shares in the pot; never starve claimers for leftover.
  let unclaimed = 0;
  for (const [id, sats] of room.battleClaimable || []) {
    if (room.battleClaimedIds?.has(id)) continue;
    unclaimed += Math.max(0, Math.round(sats) || 0);
  }
  const bal = await balanceNow();
  const tipCap = Math.min(wanted, Math.max(0, bal - unclaimed));
  if (tipCap <= 0) {
    room.battleLeftoverCollected = true;
    room.battleLeftoverSats = 0;
    potLog(
      room,
      "warn",
      `battle leftover ${wanted} sats unavailable in pot (balance ${bal}, unclaimed ${unclaimed})`,
    );
    return;
  }

  try {
    const result = await payments.collectTip(tipCap, room.potId);
    const tipSats = result.sats;
    const tipCollected = result.collected === true;
    room.battleLeftoverSats = tipSats;
    room.battleLeftoverCollected = tipCollected;
    room.battleLeftoverToken = tipCollected ? "" : result.token || "";
    recordPayout({
      room: room.name,
      potId: room.potId,
      winnerId: "developer",
      winnerPubkey: null,
      potSats: tipSats,
      winnerSats: 0,
      tipSats,
      tipPercent: 100,
      feeSats: Math.max(0, wanted - tipSats),
      collected: tipCollected,
      collectedAt: tipCollected ? Date.now() : null,
      tipToken: tipCollected ? null : result.token || null,
      mock: payments.mock,
      kind: "battle-leftover",
    });
    potLog(
      room,
      tipCollected ? "info" : "warn",
      `battle leftover → tip wallet · ${tipSats} sats${tipCollected ? "" : " pending"}`,
    );
  } catch (err) {
    potLog(room, "error", `battle leftover collect failed: ${String(err?.message || err).slice(0, 160)}`);
  }
}

/** Create a buy-in payment request (NUT-18 creq) for a freshly joined event-room racer. */
async function createBuyInInvoice(room, client) {
  try {
    // Invoice the advertised buy-in only. Mint receive fees come out of the pot
    // after the swap — payers should see 10 sats, not 11.
    room.buyInFeeSats = 0;
    const inv = await payments.createPaymentRequest({
      amountSats: room.buyInSats,
      memo: `Sats Racer event ${room.name} — buy-in ${room.buyInSats} sats`,
      baseUrl: PUBLIC_BASE_URL,
      potId: room.potId,
    });
    // Room may have been replaced/deleted or the racer left while awaiting
    if (rooms.get(room.name) !== room || !room.clients.has(client.id)) return;
    room.buyIns.set(client.id, {
      paymentHash: inv.paymentHash,
      paymentRequest: inv.paymentRequest,
      bolt11: inv.bolt11 || "",
      paidAt: 0,
    });
    send(client.ws, {
      t: "eventInvoice",
      paymentRequest: inv.paymentRequest,
      bolt11: inv.bolt11 || "",
      amountSats: room.buyInSats,
      buyInSats: room.buyInSats,
      feeSats: 0,
      mock: payments.mock,
    });
    potLog(room, "info", `buy-in request for ${client.name} · ${room.buyInSats} sats`);
  } catch (err) {
    console.warn(`[event] payment request failed for ${client.name}:`, err?.message || err);
    potLog(room, "error", `buy-in request failed for ${client.name}: ${String(err?.message || err).slice(0, 160)}`);
    // Stay connected — client used to softClose on any `error` and drop the lobby.
    send(client.ws, {
      t: "notice",
      text: "could not create buy-in request — leave and rejoin to retry",
    });
  }
}

/** Mark a racer's buy-in as paid (from /api/ecash/pay or a pasted token). */
function markBuyInPaid(room, clientId, netSats) {
  const buyIn = room.buyIns.get(clientId);
  if (!buyIn || buyIn.paidAt) return false;
  buyIn.paidAt = Date.now();
  // What actually landed in the pot wallet after mint fees (fallback: full buy-in)
  buyIn.netSats = Number.isFinite(netSats) ? Math.max(0, Math.round(netSats)) : room.buyInSats;
  const client = room.clients.get(clientId);
  console.log(`[event] ${room.name} buy-in paid by ${client?.name || clientId} (net ${buyIn.netSats})`);
  potLog(room, "info", `${client?.name || clientId} paid · net ${buyIn.netSats} sats`);
  if (client) broadcast(room, { t: "notice", text: `${client.name} paid the buy-in` });
  broadcast(room, lobbySnapshot(room));
  // Host-leave teardown: pay landed after this seat was skipped in the refund
  // pass — queue a refund onto the drain tail before rooms.delete.
  if (
    room.hostLobbyClosing &&
    client &&
    (buyIn.netSats ?? room.buyInSats) > 0 &&
    beginLobbyBuyInRefund(buyIn)
  ) {
    room.lobbyTeardownRefundTail = (room.lobbyTeardownRefundTail || Promise.resolve()).then(() =>
      refundLobbyBuyIn(room, client, client.ws, buyIn).catch(() => {}),
    );
  }
  return true;
}

/** Find (room, clientId) for a payment-request id across event rooms. */
function findBuyInByHash(paymentHash) {
  for (const room of rooms.values()) {
    if (!room.isEvent) continue;
    for (const [clientId, buyIn] of room.buyIns) {
      if (buyIn.paymentHash === paymentHash) return { room, clientId };
    }
  }
  return null;
}

/**
 * @param {import('ws').WebSocket} ws
 * @param {object} msg
 * @param {'create' | 'join'} mode
 */
function admitClient(ws, msg, mode) {
  const roomName = sanitizeRoomName(msg.room);
  const password = sanitizePassword(msg.password);
  const name = sanitizeDriverName(msg.name || "Racer");
  const accent = normalizeColor(msg.accent, 0xff3b2e);

  /** @type {Room | undefined} */
  let room = rooms.get(roomName);

  if (mode === "create") {
    if (room && room.clients.size > 0) {
      send(ws, { t: "error", message: "room already exists — pick another name or join it" });
      logRoomError(`room already exists · ${roomName}`, { room: roomName, player: name });
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      return null;
    }
    // Replace empty/stale leftover rooms so recreate always works
    room = {
      name: roomName,
      password,
      maxPlayers: clampMaxPlayers(msg.maxPlayers),
      trackId: normalizeTrackId(msg.trackId),
      kind: normalizeKind(msg.kind),
      weather: normalizeWeather(msg.weather),
      hostId: "",
      phase: "lobby",
      winnerId: "",
      voteOptions: [],
      votes: new Map(),
      voteOrder: 0,
      voteEndsAt: 0,
      wreckedIds: new Set(),
      raceStartedAt: 0,
      fireContactMs: new Map(),
      fireContactLast: new Map(),
      allWreckResetAt: 0,
      clients: new Map(),
      /** DEV live spectate — not counted in maxPlayers / not racing. */
      spectators: new Map(),
      // Event Mode: buy-in gate + winner-takes-the-pot (Race) or cube shares (Battle)
      isEvent: !!msg.event,
      eventMode: msg.event
        ? normalizeRaceMode(msg.event.mode, true)
        : "race",
      buyInSats: clampBuyIn(msg.event?.buyInSats),
      buyInFeeSats: 0,
      buyIns: new Map(),
      potSats: 0,
      potId: msg.event ? randomUUID() : "",
      potClaimed: false,
      potLogs: [],
      payoutTipSats: 0,
      payoutTipCollected: false,
      payoutTipToken: "",
      battleCubes: new Map(),
      battleEarnings: new Map(),
      battleClaimable: new Map(),
      battleClaimedIds: new Set(),
      battleClaimTips: new Map(),
      battleClaimDeadline: 0,
      battleLeftoverSats: 0,
      battleLeftoverCollected: true,
      battleLeftoverToken: "",
    };
    rooms.set(roomName, room);
    if (room.isEvent) {
      potLog(room, "info", `created · ${room.eventMode} · buy-in ${room.buyInSats} sats`);
    } else {
      roomActivity(room, "room-created", `created · multiplayer · ${room.trackId} · max ${room.maxPlayers}`);
    }
  } else {
    if (!room || room.clients.size === 0) {
      send(ws, { t: "error", message: "room not found" });
      logRoomError(`room not found · ${roomName}`, { room: roomName, player: name });
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      return null;
    }
    if (room.phase !== "lobby") {
      send(ws, { t: "error", message: "race already started" });
      logRoomError(`race already started · ${roomName}`, { room: roomName, player: name });
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      return null;
    }
    // Room types stay separate — event rooms join from Event Mode, normal rooms from Multiplayer
    if (room.isEvent !== !!msg.event) {
      const message = room.isEvent
        ? "that's an event room — join it from Event Mode"
        : "not an event room — join it from Multiplayer";
      send(ws, { t: "error", message });
      logRoomError(`${message} · ${roomName}`, { room: roomName, player: name });
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      return null;
    }
    if (password !== room.password) {
      send(ws, { t: "error", message: "wrong password" });
      logRoomError(`wrong password · ${roomName}`, { room: roomName, player: name });
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      return null;
    }
    if (room.clients.size >= room.maxPlayers) {
      send(ws, { t: "error", message: `room full (max ${room.maxPlayers})` });
      logRoomError(`room full · ${roomName} · max ${room.maxPlayers}`, { room: roomName, player: name });
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      return null;
    }
  }

  // Room vehicle class is host-chosen at create — every racer uses it.
  const kind = room.kind;
  const id = Math.random().toString(36).slice(2, 10);
  const color = normalizeColor(msg.color, pickColor(room));
  const pubkey = normalizePubkey(msg.pubkey) ?? undefined;
  // Placeholder pose — clients snap everyone to a shared start-line grid on race start.
  const slot = room.clients.size;
  /** @type {Pose} */
  const pose = {
    id,
    name,
    color,
    accent,
    kind,
    pubkey,
    x: (slot % 4) * 2.3 - 3.4,
    z: -2 - Math.floor(slot / 4) * 3.5,
    h: 0,
    s: 0,
    g: "1",
    lap: 1,
  };

  if (pubkey) touchPlayerDirectory(pubkey, name);

  /** @type {Client} */
  const client = { id, name, color, room: roomName, ws, pose, lastPoseAt: 0 };
  room.clients.set(id, client);
  if (!room.hostId || mode === "create") room.hostId = id;

  send(ws, {
    t: "welcome",
    id,
    room: roomName,
    players: roomPlayers(room),
    you: pose,
    hostId: room.hostId,
    trackId: room.trackId,
    kind: room.kind,
    weather: room.weather || "dry",
    maxPlayers: room.maxPlayers,
    phase: room.phase,
    event: eventInfo(room),
    raceMode: wireRaceMode(room),
  });
  broadcast(room, { t: "join", player: pose }, id);
  broadcast(room, { t: "notice", text: `${name} joined` });
  broadcast(room, lobbySnapshot(room));
  if (room.isEvent) {
    appendActivity({
      type: "game",
      kind: "player-joined",
      room: room.name,
      detail: `${name} joined · ${room.clients.size}/${room.maxPlayers}`,
      player: name,
      playerId: id,
    });
  } else {
    roomActivity(room, "player-joined", `${name} joined · ${room.clients.size}/${room.maxPlayers}`, {
      player: name,
      playerId: id,
    });
  }
  // Event Mode: every racer gets their own buy-in invoice
  if (room.isEvent) void createBuyInInvoice(room, client);
  console.log(
    `[${mode}] ${name} (${kind}) → ${roomName} (${room.clients.size}/${room.maxPlayers}) track=${room.trackId} weather=${room.weather || "dry"}`,
  );
  return client;
}

let presence = loadPresence();

const httpServer = createServer(async (req, res) => {
  cors(res);
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname === "/api/leaderboard" && req.method === "GET") {
    const store = loadStore();
    const trackQ = url.searchParams.get("track");
    res.writeHead(200, { "Content-Type": "application/json" });
    if (trackQ) {
      const tid = normalizeTrackId(trackQ);
      res.end(JSON.stringify({ ok: true, trackId: tid, entries: sortBoard(store[tid] || [], tid), byTrack: store }));
    } else {
      res.end(JSON.stringify({ ok: true, byTrack: store }));
    }
    return;
  }

  if (url.pathname === "/api/leaderboard" && req.method === "POST") {
    if (tooMany(res, req, "board", 12, 60_000)) return;
    const body = await readBody(req, 64 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      // Verified-only board: submissions must be signed Nostr score events.
      const score = verifyScoreEvent(data.event);
      if (!score) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "valid signed score event required" }));
        return;
      }
      const tid = normalizeTrackId(score.trackId);
      /** @type {BoardEntry} */
      const entry = {
        name: sanitizeDriverName(score.name),
        timeMs: score.timeMs,
        bestLapMs: score.bestLapMs,
        at: score.at,
        trackId: tid,
        pubkey: score.pubkey,
        eventId: score.eventId,
      };
      const store = loadStore();
      store[tid] = sortBoard([...(store[tid] || []), entry], tid);
      saveStore(store);
      touchPlayerDirectory(entry.pubkey, entry.name, Date.now());
      reseedPlayersFromLeaderboard();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, trackId: tid, entries: store[tid], byTrack: store }));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad json" }));
    }
    return;
  }

  if (url.pathname === "/api/presence" && req.method === "GET") {
    presence = prunePresence(presence);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(presenceSnapshot(presence)));
    return;
  }

  // NUT-18 payment-request transport: payer wallets POST {id, mint, unit, proofs} here.
  if (url.pathname === "/api/ecash/pay" && req.method === "POST") {
    if (tooMany(res, req, "ecash", 20, 60_000)) return;
    const body = await readBody(req, 256 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    let found = null;
    try {
      if (payments.mock) throw new Error("mock mode");
      const raw = JSON.parse(body || "{}");
      const payload = raw?.payload && typeof raw.payload === "object" ? raw.payload : raw;
      found = findBuyInByHash(
        String(payload.id || raw.id || payload.paymentId || raw.payment_id || payload.i || ""),
      );
      if (!found) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unknown payment id" }));
        return;
      }
      const buyIn = found.room.buyIns.get(found.clientId);
      // Idempotent: a timeout after a successful mint-swap looks like a failure
      // in the wallet, which then retries. 409 made that retry look like a
      // second error even though the sats were already in the pot.
      if (buyIn.paidAt) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const fresh = await payments.receivePayload({
        paymentHash: buyIn.paymentHash,
        amountSats: found.room.buyInSats,
        payload,
        potId: found.room.potId,
      });
      const netSats = Array.isArray(fresh) && fresh.length
        ? fresh.reduce((a, p) => a + Number(p.amount), 0)
        : found.room.buyInSats;
      markBuyInPaid(found.room, found.clientId, netSats);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      const buyIn = found?.clientId ? found.room.buyIns.get(found.clientId) : null;
      if (found?.room && buyIn && payments.alreadyReceived?.(buyIn.paymentHash, found.room.potId)) {
        markBuyInPaid(found.room, found.clientId, found.room.buyInSats);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (found?.room) {
        potLog(found.room, "error", `Cashu receive failed: ${String(err?.message || err).slice(0, 160)}`);
      }
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err).slice(0, 140) }));
    }
    return;
  }

  // Dev dashboard: tip stats + pending tip tokens (signed dev auth event required).
  if (url.pathname === "/api/dev/tips" && req.method === "POST") {
    if (tooMany(res, req, "dev", 30, 60_000)) return;
    const body = await readBody(req, 64 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      verifyDevEvent(data.event);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(await devTipsSummary()));
    } catch (err) {
      const status = Number(err?.status) || 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err).slice(0, 120) }));
    }
    return;
  }

  // Dev dashboard: retry a failed tip collect, or mark a withdraw as copied.
  if (url.pathname === "/api/dev/claim" && req.method === "POST") {
    if (tooMany(res, req, "dev", 30, 60_000)) return;
    const body = await readBody(req, 64 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      verifyDevEvent(data.event);
      // Retry a failed tip collect (never landed in the tip wallet).
      if (data.retryAt != null) {
        const retryAt = Math.round(Number(data.retryAt));
        const list = loadPayouts();
        const rec = list.find(
          (r) => r && Number(r.at) === retryAt && !r.collected && Number(r.tipSats) > 0 && !r.mock,
        );
        if (!rec) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "tip not found (or already collected)" }));
          return;
        }
        try {
          if (rec.tipToken) {
            // Leftover bearer token — swap it into the tip wallet (burns the token).
            const net = await payments.receiveTipToken(rec.tipToken, Math.round(Number(rec.tipSats)));
            rec.tipSats = Number.isFinite(net) && net > 0 ? net : rec.tipSats;
          } else {
            // Never left the pot — collect now.
            const result = await payments.collectTip(Math.round(Number(rec.tipSats)), rec.potId);
            rec.tipSats = result.sats;
            if (!result.collected) {
              rec.tipToken = result.token || rec.tipToken;
              savePayouts(list);
              throw new Error("tip swapped from pot but receive into tip wallet failed — retry again");
            }
          }
          rec.collected = true;
          rec.collectedAt = Date.now();
          delete rec.tipToken;
          savePayouts(list);
          console.log(`[dev] tip collected — ${rec.tipSats} sats (room ${rec.room})`);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: `retry failed — ${String(err?.message || err).slice(0, 100)}`,
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(await devTipsSummary()));
        return;
      }
      // Mark the pending withdraw as copied (token already left the tip wallet).
      const marked = payments.markWithdrawCopied();
      if (marked > 0) markCollectedTipsClaimed();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ...(await devTipsSummary()), marked }));
    } catch (err) {
      const status = Number(err?.status) || 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err).slice(0, 120) }));
    }
    return;
  }

  // Dev dashboard: export the tip wallet as a cashuA token (paste into cashu.me).
  if (url.pathname === "/api/dev/withdraw" && req.method === "POST") {
    if (tooMany(res, req, "dev", 10, 60_000)) return;
    const body = await readBody(req, 64 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      verifyDevEvent(data.event);
      const walletSats = Math.max(0, Math.round(Number(await payments.tipBalanceSats()) || 0));
      const existing = payments.pendingWithdraw();
      const amountSats = existing
        ? existing.amountSats
        : Math.max(0, Math.round(Number(data.amountSats) || walletSats));
      if (!existing && amountSats <= 0) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "tip wallet is empty" }));
        return;
      }
      await payments.withdrawTip(amountSats);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(await devTipsSummary()));
    } catch (err) {
      const status = Number(err?.status) || 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err).slice(0, 120) }));
    }
    return;
  }

  // Dev dashboard: feedback inbox — list (default), mark read, or delete.
  if (url.pathname === "/api/dev/feedback" && req.method === "POST") {
    if (tooMany(res, req, "dev", 30, 60_000)) return;
    const body = await readBody(req, 64 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      verifyDevEvent(data.event);
      const action = String(data.action || "list").toLowerCase();
      const id = String(data.id || "");
      let messages;
      try {
        if (action === "read" && id) {
          messages = await markFeedbackRead(id);
        } else if (action === "delete" && id) {
          messages = await deleteFeedback(id);
        } else {
          messages = devFeedbackList();
        }
      } catch (err) {
        console.error("[feedback] refuse to mutate unreadable feedback.json:", err?.message || err);
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "feedback temporarily unavailable" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, messages }));
    } catch (err) {
      const status = Number(err?.status) || 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err).slice(0, 120) }));
    }
    return;
  }

  if (url.pathname === "/api/presence" && req.method === "POST") {
    if (tooMany(res, req, "presence", 30, 60_000)) return;
    const body = await readBody(req, 8 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      const id = normalizeSessionId(data.id);
      if (!id) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "bad session id" }));
        return;
      }
      const now = Date.now();
      presence = prunePresence(presence, now);
      const action = String(data.action || "heartbeat").toLowerCase();
      if (action === "leave") {
        delete presence.sessions[id];
        presenceIdentities.delete(id);
        recordPresenceSample(presence, now);
        presence.updatedAt = now;
        presence.historyEpoch = PRESENCE_HISTORY_EPOCH;
      } else {
        presence.sessions[id] = now;
        recordPresencePeak(presence, now);
        const pubkey = normalizePubkeyHex(data.pubkey);
        if (pubkey) {
          const name = sanitizePlayerName(data.name);
          presenceIdentities.set(id, { pubkey, name, at: now });
          touchPlayerDirectory(pubkey, name, now);
        }
      }
      // Drop identity rows whose sessions expired.
      for (const [sid] of presenceIdentities) {
        if (!presence.sessions[sid]) presenceIdentities.delete(sid);
      }
      presence = savePresence(presence);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(presenceSnapshot(presence)));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad json" }));
    }
    return;
  }

  if (url.pathname === "/api/players" && req.method === "GET") {
    if (tooMany(res, req, "players", 40, 60_000)) return;
    ensurePlayersSeeded();
    playersDir = prunePlayers(playersDir);
    const q = url.searchParams.get("q") || "";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        players: searchPlayers(q),
        online: listOnlinePlayers(),
        source: "server",
      }),
    );
    return;
  }

  if (url.pathname === "/api/players" && req.method === "POST") {
    if (tooMany(res, req, "players-write", 20, 60_000)) return;
    const body = await readBody(req, 4 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      const pubkey = normalizePubkeyHex(data.pubkey);
      if (!pubkey) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "bad pubkey" }));
        return;
      }
      touchPlayerDirectory(pubkey, data.name, Date.now());
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          player: playersDir.players[pubkey] || null,
          source: "server",
        }),
      );
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad json" }));
    }
    return;
  }

  if (url.pathname === "/api/friend-requests" && req.method === "GET") {
    if (tooMany(res, req, "friend-requests", 60, 60_000)) return;
    friendRequestsStore = normalizeFriendRequests(friendRequestsStore);
    const pubkey = normalizePubkeyHex(url.searchParams.get("pubkey") || "");
    if (!pubkey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad pubkey" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, ...friendRequestsForPubkey(pubkey), source: "server" }));
    return;
  }

  if (url.pathname === "/api/lobby-invites" && req.method === "GET") {
    if (tooMany(res, req, "lobby-invites", 60, 60_000)) return;
    const pubkey = normalizePubkeyHex(url.searchParams.get("pubkey") || "");
    if (!pubkey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad pubkey" }));
      return;
    }
    lobbyInvitesStore = normalizeLobbyInvites(lobbyInvitesStore);
    const inboxKey = readLobbyInboxKey(req, url);
    // Passwords gate private / Event Mode rooms — never return them without inbox proof.
    if (!inboxKeyAuthorized(lobbyInvitesStore, pubkey, inboxKey)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "inbox key required" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, invites: lobbyInvitesForPubkey(pubkey), source: "server" }));
    return;
  }

  if (url.pathname === "/api/lobby-invites" && req.method === "POST") {
    if (tooMany(res, req, "lobby-invites-write", 30, 60_000)) return;
    const body = await readBody(req, 16 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      const action = String(data.action || "send").trim().toLowerCase();
      const from = normalizePubkeyHex(data.from);
      if (!from) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "bad pubkey" }));
        return;
      }
      const now = Date.now();

      if (action === "register") {
        const inboxKey = normalizeInboxKey(data.inboxKey);
        if (!inboxKey) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "bad inbox key" }));
          return;
        }
        try {
          verifyLobbyAuthEvent(data.event, from);
        } catch (err) {
          const status = Number(err?.status) || 400;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: String(err?.message || "auth failed") }));
          return;
        }
        lobbyInvitesStore = upsertInboxKey(lobbyInvitesStore, from, inboxKey, now);
        lobbyInvitesStore = saveLobbyInvites(lobbyInvitesStore);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, registered: true, source: "server" }));
        return;
      }

      if (action === "ack") {
        const id = String(data.id || "").trim().slice(0, 80);
        const inboxKey = normalizeInboxKey(data.inboxKey) || readLobbyInboxKey(req, url);
        if (!id) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "bad id" }));
          return;
        }
        lobbyInvitesStore = normalizeLobbyInvites(lobbyInvitesStore);
        if (!inboxKeyAuthorized(lobbyInvitesStore, from, inboxKey)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "inbox key required" }));
          return;
        }
        // Only the recipient can clear their invite.
        lobbyInvitesStore.invites = lobbyInvitesStore.invites.filter(
          (r) => !(r.id === id && r.to === from),
        );
        lobbyInvitesStore = saveLobbyInvites(lobbyInvitesStore);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, invites: lobbyInvitesForPubkey(from) }));
        return;
      }

      // action === "send" — exact recipient list only (never expand to all friends).
      try {
        verifyLobbyAuthEvent(data.event, from);
      } catch (err) {
        const status = Number(err?.status) || 400;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || "auth failed") }));
        return;
      }
      const fromName = sanitizePlayerName(data.fromName);
      const room = String(data.room || "")
        .replace(/[^\w\- ]/g, "")
        .trim()
        .slice(0, 24);
      const password = String(data.password || "").slice(0, 32);
      const trackId = typeof data.trackId === "string" ? data.trackId.slice(0, 40) : "";
      const rawTargets = Array.isArray(data.to)
        ? data.to
        : Array.isArray(data.friendPubkeys)
          ? data.friendPubkeys
          : [];
      const targets = [
        ...new Set(rawTargets.map((t) => normalizePubkeyHex(t)).filter((pk) => pk && pk !== from)),
      ].slice(0, 6);
      if (!room || !targets.length) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "room and at least one recipient required" }));
        return;
      }
      const created = [];
      for (const to of targets) {
        const id = `${from.slice(0, 8)}-${to.slice(0, 8)}-${now}-${room}`;
        // Replace any prior pending invite from this host to this peer for same room.
        lobbyInvitesStore.invites = lobbyInvitesStore.invites.filter(
          (r) => !(r.from === from && r.to === to && r.room === room),
        );
        const row = { id, from, to, fromName, room, password, trackId, at: now };
        lobbyInvitesStore.invites.push(row);
        created.push({ id, to });
      }
      lobbyInvitesStore = saveLobbyInvites(lobbyInvitesStore);
      touchPlayerDirectory(from, fromName, now);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, sent: created.length, created, source: "server" }));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad json" }));
    }
    return;
  }

  if (url.pathname === "/api/friend-requests" && req.method === "POST") {
    if (tooMany(res, req, "friend-requests-write", 30, 60_000)) return;
    const body = await readBody(req, 32 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      const action = String(data.action || "").trim().toLowerCase();
      const from = normalizePubkeyHex(data.from);
      const to = normalizePubkeyHex(data.to);
      const fromName = sanitizePlayerName(data.fromName);
      const now = Date.now();

      // Client heal after redeploys: merge this browser's local inbox into the durable store.
      if (action === "sync") {
        if (!from) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "bad pubkey" }));
          return;
        }
        const outgoing = Array.isArray(data.outgoing) ? data.outgoing : [];
        const incoming = Array.isArray(data.incoming) ? data.incoming : [];
        const friends = Array.isArray(data.friends) ? data.friends : [];
        for (const row of outgoing) {
          if (!row || typeof row !== "object") continue;
          const peer = normalizePubkeyHex(row.pubkey || row.to);
          if (!peer || peer === from) continue;
          const at =
            typeof row.at === "number" && Number.isFinite(row.at) ? Math.round(row.at) : now;
          // fromName must be THIS user's display name — never the peer's name.
          // Using row.name here used to rewrite pending requests as the peer,
          // so the acceptor stored the friend labeled as themselves.
          friendRequestsStore.pending = friendRequestsStore.pending.filter(
            (r) => !(r.from === from && r.to === peer),
          );
          // Skip if already friends
          const already = friendRequestsStore.friendships.some(
            (r) => friendshipKey(r.a, r.b) === friendshipKey(from, peer),
          );
          if (!already) {
            friendRequestsStore.pending.push({ from, to: peer, fromName, at });
          }
        }
        for (const row of incoming) {
          if (!row || typeof row !== "object") continue;
          const peer = normalizePubkeyHex(row.pubkey || row.from);
          if (!peer || peer === from) continue;
          const at =
            typeof row.at === "number" && Number.isFinite(row.at) ? Math.round(row.at) : now;
          const name = sanitizePlayerName(row.name || row.fromName || "RACER");
          friendRequestsStore.pending = friendRequestsStore.pending.filter(
            (r) => !(r.from === peer && r.to === from),
          );
          const already = friendRequestsStore.friendships.some(
            (r) => friendshipKey(r.a, r.b) === friendshipKey(from, peer),
          );
          if (!already) {
            friendRequestsStore.pending.push({ from: peer, to: from, fromName: name, at });
          }
        }
        for (const row of friends) {
          if (!row || typeof row !== "object") continue;
          const peer = normalizePubkeyHex(row.pubkey);
          if (!peer || peer === from) continue;
          const at =
            typeof row.at === "number" && Number.isFinite(row.at) ? Math.round(row.at) : now;
          let peerName = sanitizePlayerName(row.name);
          // Don't poison the peer's label with our own display name.
          if (peerName && fromName && peerName.toLowerCase() === fromName.toLowerCase()) {
            peerName = "RACER";
          }
          const existing = friendRequestsStore.friendships.find(
            (r) => friendshipKey(r.a, r.b) === friendshipKey(from, peer),
          );
          // Prefer an already-known real peer name over a weak heal.
          if (existing) {
            const knownPeer =
              existing.a === from ? existing.bName : existing.aName;
            if (
              knownPeer &&
              knownPeer !== "RACER" &&
              (!peerName || peerName === "RACER")
            ) {
              peerName = knownPeer;
            }
          }
          friendRequestsStore = upsertFriendship(
            friendRequestsStore,
            from,
            peer,
            fromName || "RACER",
            peerName,
            at,
          );
          // Drop any pending either way once friendship exists.
          friendRequestsStore.pending = friendRequestsStore.pending.filter(
            (r) =>
              !(r.from === from && r.to === peer) && !(r.from === peer && r.to === from),
          );
        }
        friendRequestsStore = saveFriendRequests(friendRequestsStore);
        touchPlayerDirectory(from, fromName, now);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...friendRequestsForPubkey(from), source: "server" }));
        return;
      }

      if (!from || !to || from === to) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "bad pubkeys" }));
        return;
      }
      if (action === "request") {
        const reverse = friendRequestsStore.pending.find((r) => r.from === to && r.to === from);
        if (reverse) {
          friendRequestsStore.pending = friendRequestsStore.pending.filter(
            (r) => !(r.from === to && r.to === from) && !(r.from === from && r.to === to),
          );
          friendRequestsStore.accepts.push({ from, to, fromName, at: now });
          friendRequestsStore.accepts.push({
            from: to,
            to: from,
            fromName: reverse.fromName,
            at: now,
          });
          // Fresh mutual request overrides a prior REMOVE.
          friendRequestsStore = clearSeveredFriendship(friendRequestsStore, from, to);
          friendRequestsStore = upsertFriendship(
            friendRequestsStore,
            from,
            to,
            fromName,
            reverse.fromName,
            now,
          );
          friendRequestsStore = saveFriendRequests(friendRequestsStore);
          touchPlayerDirectory(from, fromName, now);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, mutual: true, ...friendRequestsForPubkey(from) }));
          return;
        }
        friendRequestsStore.pending = friendRequestsStore.pending.filter(
          (r) => !(r.from === from && r.to === to),
        );
        friendRequestsStore.pending.push({ from, to, fromName, at: now });
        friendRequestsStore = saveFriendRequests(friendRequestsStore);
        touchPlayerDirectory(from, fromName, now);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...friendRequestsForPubkey(from) }));
        return;
      }
      if (action === "accept") {
        const pending = friendRequestsStore.pending.find((r) => r.from === to && r.to === from);
        // Fresh accept overrides a prior REMOVE.
        friendRequestsStore = clearSeveredFriendship(friendRequestsStore, from, to);
        if (!pending) {
          // Still record friendship if both sides already agreed locally.
          friendRequestsStore = upsertFriendship(
            friendRequestsStore,
            from,
            to,
            fromName,
            sanitizePlayerName(data.toName || "RACER"),
            now,
          );
          friendRequestsStore.pending = friendRequestsStore.pending.filter(
            (r) => !(r.from === to && r.to === from) && !(r.from === from && r.to === to),
          );
          friendRequestsStore = saveFriendRequests(friendRequestsStore);
          touchPlayerDirectory(from, fromName, now);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, ...friendRequestsForPubkey(from) }));
          return;
        }
        friendRequestsStore.pending = friendRequestsStore.pending.filter(
          (r) => !(r.from === to && r.to === from) && !(r.from === from && r.to === to),
        );
        friendRequestsStore.accepts.push({ from, to, fromName, at: now });
        friendRequestsStore = upsertFriendship(
          friendRequestsStore,
          from,
          to,
          fromName,
          pending.fromName,
          now,
        );
        friendRequestsStore = saveFriendRequests(friendRequestsStore);
        touchPlayerDirectory(from, fromName, now);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...friendRequestsForPubkey(from) }));
        return;
      }
      if (action === "decline") {
        friendRequestsStore.pending = friendRequestsStore.pending.filter(
          (r) => !(r.from === to && r.to === from),
        );
        friendRequestsStore = saveFriendRequests(friendRequestsStore);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...friendRequestsForPubkey(from) }));
        return;
      }
      if (action === "unfriend") {
        friendRequestsStore = severFriendship(friendRequestsStore, from, to, now);
        friendRequestsStore = saveFriendRequests(friendRequestsStore);
        touchPlayerDirectory(from, fromName, now);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...friendRequestsForPubkey(from) }));
        return;
      }
      if (action === "clear-accept") {
        friendRequestsStore.accepts = friendRequestsStore.accepts.filter(
          (r) => !(r.from === to && r.to === from),
        );
        friendRequestsStore = saveFriendRequests(friendRequestsStore);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...friendRequestsForPubkey(from) }));
        return;
      }
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad action" }));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad json" }));
    }
    return;
  }

  if (url.pathname === "/api/feedback" && req.method === "GET") {
    // Inbox contents are private to the owner (emailed) — only expose a count.
    const store = loadFeedback();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, count: store.messages.length, source: "server" }));
    return;
  }

  if (url.pathname === "/api/feedback" && req.method === "POST") {
    if (tooMany(res, req, "feedback", 5, 60_000)) return;
    const body = await readBody(req, 16 * 1024);
    if (body === null) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "payload too large" }));
      return;
    }
    try {
      const data = JSON.parse(body || "{}");
      const msg = normalizeFeedbackMessage({
        id: data.id,
        text: data.text,
        createdAt: data.createdAt ?? Date.now(),
        name: data.name,
      });
      if (!msg) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "bad feedback" }));
        return;
      }
      let saved;
      try {
        saved = await withFeedbackLock(async () => {
          const store = loadFeedback({ allowEmptyOnCorrupt: false });
          store.messages = [msg, ...store.messages.filter((m) => m.id !== msg.id)];
          return saveFeedback(store);
        });
      } catch (err) {
        console.error("[feedback] refuse to save over unreadable feedback.json:", err?.message || err);
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "feedback temporarily unavailable" }));
        return;
      }
      // Forward to the feedback inbox (best-effort — local log is the backup)
      let emailed = false;
      try {
        await sendFeedbackEmail(msg);
        emailed = true;
      } catch (err) {
        console.warn(`[feedback] email relay failed:`, err?.message || err);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, messages: saved.messages, source: "server", emailed }));
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad json" }));
    }
    return;
  }

  if (url.pathname === "/healthz" || url.pathname === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, uptime: process.uptime() }));
    return;
  }

  if (url.pathname === "/api/status") {
    res.writeHead(200, { "Content-Type": "application/json" });
    const stats = [...rooms.values()].map((room) => ({
      room: room.name,
      players: room.clients.size,
      phase: room.phase,
      maxPlayers: room.maxPlayers,
      trackId: room.trackId,
    }));
    res.end(
      JSON.stringify({
        ok: true,
        rooms: stats,
        presence: presenceSnapshot(prunePresence(presence)),
        payments: payments.mock ? "mock" : "live",
        mint: payments.mintUrl,
        devPubkey: /^[0-9a-f]{64}$/.test(DEV_PUBKEY) ? DEV_PUBKEY : null,
      }),
    );
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    if (tryServeStatic(url.pathname, res)) return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: false, error: "not found" }));
});

const PAD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** @type {Map<string, { code: string, host: import('ws').WebSocket, phone: import('ws').WebSocket | null }>} */
const padSessions = new Map();
/** @type {WeakMap<import('ws').WebSocket, { role: "host" | "phone", code: string }>} */
const padSockets = new WeakMap();

function padLanHost() {
  for (const infos of Object.values(networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info && info.family === "IPv4" && !info.internal) return info.address;
    }
  }
  return null;
}

function makePadCode() {
  let code = "";
  for (let i = 0; i < 6; i++) code += PAD_ALPHABET[randomInt(PAD_ALPHABET.length)];
  return padSessions.has(code) ? makePadCode() : code;
}

function padAxis(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, n));
}

function endPadSocket(ws) {
  const meta = padSockets.get(ws);
  if (!meta) return;
  padSockets.delete(ws);
  const session = padSessions.get(meta.code);
  if (!session) return;
  if (meta.role === "host" && session.host === ws) {
    if (session.phone && session.phone.readyState === 1) {
      send(session.phone, { t: "pad-unlinked" });
    }
    padSessions.delete(meta.code);
    return;
  }
  if (meta.role === "phone" && session.phone === ws) {
    session.phone = null;
    if (session.host.readyState === 1) send(session.host, { t: "pad-unlinked" });
  }
}

/** Phone controller pairing. Returns true when the message was a pad message. */
function handlePadMessage(ws, msg) {
  if (typeof msg.t !== "string" || !msg.t.startsWith("pad-")) return false;

  if (msg.t === "pad-host") {
    endPadSocket(ws);
    const code = makePadCode();
    padSessions.set(code, { code, host: ws, phone: null });
    padSockets.set(ws, { role: "host", code });
    send(ws, { t: "pad-ready", code, lanHost: padLanHost() });
    return true;
  }

  if (msg.t === "pad-join") {
    const code = String(msg.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
    const session = padSessions.get(code);
    if (!session || session.host.readyState !== 1) {
      send(ws, { t: "pad-error", message: "Code isn't waiting" });
      return true;
    }
    if (session.phone && session.phone !== ws) {
      const old = session.phone;
      padSockets.delete(old);
      session.phone = null;
      if (old.readyState === 1) send(old, { t: "pad-unlinked" });
      try { old.close(); } catch { /* already gone */ }
    }
    const prior = padSockets.get(ws);
    if (prior && !(prior.role === "phone" && prior.code === code)) endPadSocket(ws);
    session.phone = ws;
    padSockets.set(ws, { role: "phone", code });
    send(session.host, { t: "pad-linked" });
    send(ws, { t: "pad-joined", code });
    return true;
  }

  const meta = padSockets.get(ws);
  const session = meta ? padSessions.get(meta.code) : null;
  if (!session || !meta) return true;

  if (msg.t === "pad-screen" && meta.role === "host") {
    if (!session.phone || session.phone.readyState !== 1) return true;
    send(session.phone, { t: "pad-screen", screen: msg.screen === "drive" ? "drive" : "menu" });
    return true;
  }

  if (msg.t === "pad-menu" && meta.role === "phone") {
    const key = String(msg.key || "");
    if (!["up", "down", "left", "right", "ok", "back", "race", "garage"].includes(key)) return true;
    send(session.host, { t: "pad-menu", key });
    return true;
  }

  if (msg.t === "pad-drive" && meta.role === "phone") {
    const now = Date.now();
    if (ws.padDriveAt && now - ws.padDriveAt < 8) return true;
    ws.padDriveAt = now;
    const shift = msg.shift === 1 || msg.shift === -1 ? msg.shift : 0;
    send(session.host, {
      t: "pad-drive",
      steer: padAxis(msg.steer, -1, 1),
      throttle: padAxis(msg.throttle, 0, 1),
      brake: padAxis(msg.brake, 0, 1),
      handbrake: padAxis(msg.handbrake, 0, 1),
      shift,
      pause: msg.pause === true,
    });
    return true;
  }

  return true;
}

const wss = new WebSocketServer({ server: httpServer });

wss.on("connection", (ws) => {
  // Disable Nagle: 30Hz pose frames are tiny — buffering them for ACKs clumps
  // delivery into freeze-then-burst (the classic "everyone teleports" jank).
  ws._socket?.setNoDelay?.(true);
  /** @type {Client | null} */
  let client = null;
  /** @type {{ id: string, name: string, room: string, ws: import("ws").WebSocket, targetId: string } | null} */
  let spectator = null;

  ws.on("error", (err) => {
    console.warn("[ws] socket error:", err?.message || err);
    logRoomError(`WS error${client ? ` · ${client.name}` : ""}: ${String(err?.message || err).slice(0, 160)}`, {
      kind: "ws-error",
      level: "error",
      room: client?.room,
      player: client?.name,
      playerId: client?.id,
    });
  });

  ws.on("message", (data) => {
    try {
    // Hard cap: legit messages are ≤ a few KB (claimPot carries a token).
    if (data.length > 16_384) {
      send(ws, { t: "error", message: "message too large" });
      logRoomError("WS message too large", {
        kind: "ws-error",
        room: client?.room,
        player: client?.name,
        playerId: client?.id,
      });
      return;
    }
    let msg;
    try {
      msg = JSON.parse(String(data));
    } catch {
      send(ws, { t: "error", message: "bad json" });
      logRoomError("WS bad json", {
        kind: "ws-error",
        room: client?.room,
        player: client?.name,
        playerId: client?.id,
      });
      return;
    }

    if (msg.t === "ping") {
      send(ws, { t: "pong", n: msg.n });
      return;
    }

    if (handlePadMessage(ws, msg)) return;

    if (msg.t === "spectate") {
      if (client || spectator) return;
      spectator = admitSpectator(ws, msg);
      return;
    }

    if (msg.t === "create" || msg.t === "join") {
      if (client || spectator) return;
      client = admitClient(ws, msg, msg.t === "create" ? "create" : "join");
      return;
    }

    // Spectators only need ping / disconnect — ignore gameplay messages.
    if (spectator) return;

    if (!client) {
      send(ws, { t: "error", message: "join first" });
      return;
    }

    const room = rooms.get(client.room);
    if (!room) {
      send(ws, { t: "error", message: "room gone" });
      logRoomError(`room gone · ${client.room}`, {
        room: client.room,
        player: client.name,
        playerId: client.id,
        level: "error",
      });
      return;
    }

    if (msg.t === "rtc") {
      const to = typeof msg.to === "string" ? msg.to.slice(0, 16) : "";
      const peer = room.clients.get(to);
      const signal = msg.signal;
      if (!peer || peer.id === client.id || !signal || typeof signal !== "object") return;
      const kind = signal.kind;
      if (kind !== "offer" && kind !== "answer" && kind !== "ice") return;
      if (JSON.stringify(signal).length > 12_000) return;
      send(peer.ws, { t: "rtc", from: client.id, signal });
      return;
    }

    if (msg.t === "start") {
      if (client.id !== room.hostId) {
        send(ws, { t: "notice", text: "only the host can start" });
        return;
      }
      if (room.phase !== "lobby") return;
      // Event Mode: the pot must be fully bought in before the race can start
      if (room.isEvent) {
        const unpaid = [...room.clients.values()].filter((c) => !room.buyIns.get(c.id)?.paidAt);
        if (unpaid.length > 0) {
          send(ws, {
            t: "notice",
            text: `waiting for buy-ins: ${unpaid.map((c) => c.name).join(", ")}`,
          });
          return;
        }
        // Pot = what actually landed (mint fees absorbed by the house)
        room.potSats = [...room.clients.values()].reduce(
          (sum, c) => sum + (room.buyIns.get(c.id)?.netSats ?? room.buyInSats),
          0,
        );
        potLog(room, "info", `race start · pot ${room.potSats} sats · ${room.clients.size} paid`);
      }
      if (msg.trackId != null) room.trackId = normalizeTrackId(msg.trackId);
      // Host may re-assert create-room weather on play (belt-and-suspenders).
      if (msg.weather != null && msg.weather !== "") {
        room.weather = normalizeWeather(msg.weather);
      }
      room.phase = "racing";
      room.winnerId = "";
      room.voteOptions = [];
      room.votes.clear();
      room.voteOrder = 0;
      room.voteEndsAt = 0;
      room.raceStartedAt = Date.now();
      clearWrecks(room);
      room.battleCubes = new Map();
      room.battleEarnings = new Map();
      room.battleClaimable = new Map();
      room.battleClaimedIds = new Set();
      room.battleClaimTips = new Map();
      room.battleClaimDeadline = 0;
      room.battleLeftoverSats = 0;
      room.battleLeftoverCollected = true;
      room.battleLeftoverToken = "";
      room.payoutTipSats = 0;
      room.payoutTipCollected = false;
      room.payoutTipToken = "";
      /** @type {import('../shared/battleCubes.mjs').BattleCube[] | undefined} */
      let battleCubesWire;
      if (room.isEvent && room.eventMode === "battle") {
        const built = buildBattleCubes(room.trackId, room.potSats, room.potId || room.name);
        for (const c of built) {
          room.battleCubes.set(c.id, { ...c, takenBy: "" });
        }
        battleCubesWire = built;
        potLog(room, "info", `battle cubes · ${built.length} · ${room.potSats} sats`);
      }
      const at = Date.now() + 250;
      broadcast(room, {
        t: "start",
        at,
        trackId: room.trackId,
        kind: room.kind,
        weather: room.weather || "dry",
        battleCubes: battleCubesWire,
      });
      console.log(`[start] ${room.name} by ${client.name} → ${room.trackId} ${room.kind} ${room.weather || "dry"} (${room.clients.size}p)${room.eventMode !== "race" ? ` ${room.eventMode}` : ""}`);
      roomActivity(
        room,
        "race-start",
        `race start · ${room.trackId} · ${room.kind} · ${room.eventMode} · ${room.clients.size}p · host ${client.name}`,
        { player: client.name, playerId: client.id },
      );
      return;
    }

    if (msg.t === "pose") {
      // Keep poses flowing while finished too — the finisher's car coasts to a
      // stop and remotes must see it settle, not freeze mid-corner.
      if (room.phase !== "racing" && room.phase !== "finished") return;
      // Burning wrecks stay put — ignore further driving.
      if (room.wreckedIds?.has(client.id)) {
        client.pose.s = 0;
        return;
      }
      const now = Date.now();
      // Accept jitter around the 90Hz client cadence (drops ~2× tick-rate senders).
      if (now - client.lastPoseAt < NET_TICK_MS * 0.55) return;
      client.lastPoseAt = now;
      const p = client.pose;
      // Sanity clamps — the client is untrusted; keep poses inside plausible bounds.
      p.x = Math.max(-20_000, Math.min(20_000, +msg.x || 0));
      p.z = Math.max(-20_000, Math.min(20_000, +msg.z || 0));
      let h = +msg.h || 0;
      while (h > Math.PI) h -= Math.PI * 2;
      while (h < -Math.PI) h += Math.PI * 2;
      p.h = h;
      p.s = Math.max(-150, Math.min(150, +msg.s || 0)); // ±540 km/h ceiling
      p.g = String(msg.g || "1").slice(0, 2);
      p.lap = Math.max(1, Math.min(99, msg.lap | 0));
      // Ignore client kind — room class is locked by the host at create.
      p.kind = room.kind;
      if (Number.isFinite(Number(msg.color)) && Number(msg.color) > 0) {
        p.color = Math.round(Number(msg.color)) & 0xffffff;
        client.color = p.color;
      }
      if (Number.isFinite(Number(msg.accent)) && Number(msg.accent) > 0) {
        p.accent = Math.round(Number(msg.accent)) & 0xffffff;
      }
    }

    if (msg.t === "crash") {
      if (room.phase !== "racing" || room.winnerId) return;
      markWrecked(room, client, "crash");
      return;
    }

    if (msg.t === "pickupCube") {
      if (!room.isEvent || room.eventMode !== "battle" || room.phase !== "racing") return;
      // Race still in progress — pickups stop once someone finishes (leftover seals then).
      if (room.winnerId) return;
      if (room.wreckedIds?.has(client.id)) return;
      const cubeId = Math.round(Number(msg.cubeId));
      if (!Number.isFinite(cubeId)) return;
      const cube = room.battleCubes?.get(cubeId);
      // takenBy set atomically — never double-award the same cube.
      if (!cube || cube.takenBy) return;

      // Prefer the freshest client pose on the pickup message (pose ticks are ~30Hz
      // and can lag a full car-length behind the visual hit). Clamp to last pose.
      let px = client.pose.x;
      let pz = client.pose.z;
      const claimX = Number(msg.x);
      const claimZ = Number(msg.z);
      if (Number.isFinite(claimX) && Number.isFinite(claimZ)) {
        const cx = Math.max(-20_000, Math.min(20_000, claimX));
        const cz = Math.max(-20_000, Math.min(20_000, claimZ));
        const ddx = cx - client.pose.x;
        const ddz = cz - client.pose.z;
        const slack = BATTLE_PICKUP_POSE_SLACK;
        if (ddx * ddx + ddz * ddz <= slack * slack) {
          px = cx;
          pz = cz;
          // Keep authority pose in sync so the next check isn't stale.
          client.pose.x = cx;
          client.pose.z = cz;
        }
      }

      const dx = px - cube.x;
      const dz = pz - cube.z;
      const r = BATTLE_PICKUP_RADIUS;
      if (dx * dx + dz * dz > r * r) return;
      cube.takenBy = client.id;
      const next = (room.battleEarnings.get(client.id) || 0) + cube.sats;
      room.battleEarnings.set(client.id, next);
      /** @type {Record<string, number>} */
      const battleEarnings = {};
      for (const [id, sats] of room.battleEarnings) battleEarnings[id] = sats;
      broadcast(room, {
        t: "cubeTaken",
        cubeId,
        byId: client.id,
        byName: client.name,
        sats: cube.sats,
        earnings: next,
        battleEarnings,
      });
      return;
    }

    if (msg.t === "finish") {
      if (room.phase !== "racing" || room.winnerId) return;
      if (room.wreckedIds?.has(client.id)) return;
      const timeMs = Math.max(1_000, Math.min(3_600_000, Math.round(Number(msg.timeMs) || 0)));
      declareRaceWinner(room, client, timeMs);
      return;
    }

    if (msg.t === "vote") {
      if (room.phase !== "finished" || room.votes.has(client.id)) return;
      const trackId = String(msg.trackId || "");
      if (!room.voteOptions.includes(trackId)) return;
      room.votes.set(client.id, { trackId, order: ++room.voteOrder });
      broadcastVoteState(room);
      return;
    }

    if (msg.t === "leave") {
      // Explicit leave — refund / haul drop before the socket closes.
      const leaving = client;
      client = null;
      void removeClientFromRoom(room, leaving, ws).finally(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      });
      return;
    }

    if (msg.t === "submitToken") {
      // Manual fallback: player pastes a cashuA token instead of scanning the request.
      if (!room.isEvent || room.phase !== "lobby" || payments.mock) return;
      const buyIn = room.buyIns.get(client.id);
      if (!buyIn || buyIn.paidAt) return;
      void (async () => {
        try {
          const fresh = await payments.receiveToken({
            amountSats: room.buyInSats,
            token: String(msg.token || ""),
          });
          await depositProofs(fresh, room.potId);
          markBuyInPaid(room, client.id, fresh.reduce((a, p) => a + Number(p.amount), 0));
        } catch (err) {
          potLog(room, "error", `pasted token rejected for ${client.name}: ${String(err?.message || err).slice(0, 160)}`);
          send(ws, { t: "notice", text: `token rejected — ${String(err?.message || err).slice(0, 100)}` });
        }
      })();
      return;
    }

    if (msg.t === "claimPot") {
      if (!room.isEvent || room.phase !== "finished") return;
      const tipPercent = Math.max(0, Math.min(100, Math.round(Number(msg.tipPercent) || 0)));
      const isBattle = room.eventMode === "battle";

      if (isBattle) {
        const claimable = Math.max(0, Math.round(room.battleClaimable?.get(client.id) || 0));
        if (claimable <= 0) {
          send(ws, { t: "payoutResult", ok: false, error: "nothing to claim — collect cubes next time" });
          return;
        }
        if (room.battleClaimedIds?.has(client.id)) {
          send(ws, { t: "payoutResult", ok: false, error: "already claimed" });
          return;
        }
        room.battleClaimedIds.add(client.id);
        room.battleClaimTips ??= new Map();
        potLog(room, "info", `battle claim started by ${client.name} · ${claimable} sats · tip ${tipPercent}%`);
        void (async () => {
          try {
            // Retry leftover→tip if finish collect failed / tip-wallet receive pending.
            await collectBattleLeftover(room);
            const perSendFee = Math.max(0, await payments.sendFeeSats(room.potId).catch(() => 0));
            const balanceNow = async () =>
              Promise.resolve()
                .then(() => payments.potBalanceSats?.(room.potId))
                .then((v) => (Number.isFinite(v) ? v : 0))
                .catch(() => 0);

            const bal = await balanceNow();
            // Cap this share so concurrent claimers can't overdraw the pot.
            const shareCap = Math.min(claimable, bal);
            // Mirror race claim tip accounting — persist tip state so retries
            // never double-tip or drop a pending tip bearer token.
            /** @type {BattleClaimTip} */
            let tipState = room.battleClaimTips.get(client.id) || {
              tipSats: 0,
              tipCollected: false,
              tipToken: "",
            };
            let tipSats = tipState.tipSats || 0;
            let tipCollected = tipState.tipCollected === true;

            if (!tipCollected && tipState.tipToken) {
              try {
                const net = await payments.receiveTipToken(tipState.tipToken, tipSats);
                tipSats = Number.isFinite(net) && net > 0 ? net : tipSats;
                tipCollected = true;
                tipState = { tipSats, tipCollected: true, tipToken: "" };
                room.battleClaimTips.set(client.id, tipState);
              } catch (err) {
                console.warn(`[event] battle tip token collect failed:`, err?.message || err);
                potLog(
                  room,
                  "warn",
                  `battle tip token collect failed: ${String(err?.message || err).slice(0, 160)}`,
                );
              }
            }

            if (!tipCollected && !tipState.tipToken) {
              const tipWanted = Math.floor((shareCap * tipPercent) / 100);
              const tipCap = Math.min(tipWanted, Math.max(0, shareCap - perSendFee));
              if (tipCap > 0) {
                const result = await payments.collectTip(tipCap, room.potId);
                tipSats = result.sats;
                tipCollected = result.collected === true;
                tipState = {
                  tipSats,
                  tipCollected,
                  tipToken: tipCollected ? "" : result.token || "",
                };
                room.battleClaimTips.set(client.id, tipState);
                if (!tipCollected) {
                  potLog(room, "warn", `battle tip ${tipSats} swapped but tip-wallet receive failed`);
                }
              } else {
                tipSats = 0;
                tipCollected = true;
                tipState = { tipSats: 0, tipCollected: true, tipToken: "" };
                room.battleClaimTips.set(client.id, tipState);
              }
            } else {
              tipSats = tipState.tipSats || 0;
              tipCollected = tipState.tipCollected === true;
            }

            const remaining = await balanceNow();
            // Tip already left the pot (collected or held as tipToken). Cap by
            // original claimable − tip so retries never double-subtract tipSats.
            const maxPlayer = Math.max(0, claimable - tipSats);
            const winnerSats = Math.max(0, Math.min(maxPlayer, remaining - perSendFee));
            if (winnerSats <= 0 && tipSats <= 0) throw new Error("share too small to pay out");
            let winnerToken = "";
            if (winnerSats > 0) {
              const sent = await payments.sendToken(winnerSats, { includeFees: true, potId: room.potId });
              winnerToken = sent.token;
            }

            const feeSats = Math.max(0, claimable - winnerSats - tipSats);
            recordPayout({
              room: room.name,
              potId: room.potId,
              winnerId: client.id,
              winnerPubkey: client.pose.pubkey || null,
              potSats: claimable,
              winnerSats,
              tipSats,
              tipPercent,
              feeSats,
              collected: tipCollected,
              collectedAt: tipCollected ? Date.now() : null,
              tipToken: tipCollected ? null : tipState.tipToken || null,
              mock: payments.mock,
            });
            // Claim completed — tip leftover (if any) stays on disk via recordPayout.
            room.battleClaimTips.delete(client.id);
            room.battleClaimable.delete(client.id);
            send(ws, {
              t: "payoutResult",
              ok: true,
              token: winnerToken,
              winnerSats,
              tipSats,
              tipCollected,
              feeSats,
              mock: payments.mock,
            });
            broadcast(room, {
              t: "notice",
              text: `${client.name} claimed ${winnerSats} sats from battle`,
            });
            const info = eventInfo(room);
            if (info) broadcast(room, { t: "eventUpdate", event: info });
            potLog(
              room,
              tipCollected ? "info" : "warn",
              `battle claimed · ${client.name} ${winnerSats} · tip ${tipSats}${tipCollected ? "" : " pending"} · fee ${feeSats}`,
            );
          } catch (err) {
            // Unlock claim retry; tip state stays so we never double-tip.
            room.battleClaimedIds.delete(client.id);
            potLog(room, "error", `battle claim failed: ${String(err?.message || err).slice(0, 160)}`);
            send(ws, { t: "payoutResult", ok: false, error: String(err?.message || err).slice(0, 140) });
          }
        })();
        return;
      }

      if (client.id !== room.winnerId) return;
      if (room.potClaimed || room.potSats <= 0) {
        send(ws, { t: "payoutResult", ok: false, error: "pot already claimed" });
        return;
      }
      room.potClaimed = true; // lock before paying — no double claims
      potLog(room, "info", `claim started by ${client.name} · tip ${tipPercent}%`);
      void (async () => {
        try {
          // Fee comes OUT OF THE POT, never out of the dev tip. The tip is paid
          // FIRST and whole at the chosen percent, then swapped into the tip
          // wallet at the mint so the bearer token never sits around to be
          // double-spent. The winner then gets what's left minus their send fee.
          const perSendFee = Math.max(0, await payments.sendFeeSats(room.potId).catch(() => 0));
          const balanceNow = async () =>
            Promise.resolve()
              .then(() => payments.potBalanceSats?.(room.potId))
              .then((v) => (Number.isFinite(v) ? v : 0))
              .catch(() => 0);

          // 1) Dev tip first — collect into the tip wallet. Skip if a previous
          //    attempt already moved it (winner send may have failed after).
          let tipSats = room.payoutTipSats || 0;
          let tipCollected = room.payoutTipCollected === true;
          if (!tipCollected && room.payoutTipToken) {
            try {
              const net = await payments.receiveTipToken(room.payoutTipToken, tipSats);
              tipSats = Number.isFinite(net) && net > 0 ? net : tipSats;
              tipCollected = true;
              room.payoutTipCollected = true;
              room.payoutTipSats = tipSats;
              room.payoutTipToken = "";
            } catch (err) {
              console.warn(`[event] leftover tip token collect failed:`, err?.message || err);
              potLog(room, "warn", `leftover tip token collect failed: ${String(err?.message || err).slice(0, 160)}`);
            }
          }
          if (!tipCollected && !room.payoutTipToken) {
            const tipWanted = Math.floor((room.potSats * tipPercent) / 100);
            const tipCap = Math.min(tipWanted, Math.max(0, (await balanceNow()) - perSendFee));
            if (tipCap > 0) {
              const result = await payments.collectTip(tipCap, room.potId);
              tipSats = result.sats;
              tipCollected = result.collected === true;
              room.payoutTipSats = tipSats;
              room.payoutTipCollected = tipCollected;
              room.payoutTipToken = result.token || "";
              if (!tipCollected) {
                potLog(room, "warn", `tip ${tipSats} swapped from pot but tip-wallet receive failed`);
              }
            } else {
              room.payoutTipSats = 0;
              room.payoutTipCollected = true;
            }
          }

          // 2) Winner gets everything left in THIS event's pot, minus send fee.
          const remaining = await balanceNow();
          const winnerSats = Math.max(0, remaining - perSendFee);
          if (winnerSats <= 0 && tipSats <= 0) throw new Error("pot too small to pay out");
          let winnerToken = "";
          if (winnerSats > 0) {
            const sent = await payments.sendToken(winnerSats, { includeFees: true, potId: room.potId });
            winnerToken = sent.token;
          }

          const feeSats = Math.max(0, room.potSats - winnerSats - tipSats);
          recordPayout({
            room: room.name,
            potId: room.potId,
            winnerId: client.id,
            winnerPubkey: client.pose.pubkey || null,
            potSats: room.potSats,
            winnerSats,
            tipSats,
            tipPercent,
            feeSats,
            collected: tipCollected,
            collectedAt: tipCollected ? Date.now() : null,
            // Leftover bearer token stays on disk for a server-side retry only.
            tipToken: tipCollected ? null : room.payoutTipToken || null,
            mock: payments.mock,
          });
          send(ws, {
            t: "payoutResult",
            ok: true,
            token: winnerToken,
            winnerSats,
            tipSats,
            tipCollected,
            feeSats,
            mock: payments.mock,
          });
          broadcast(room, { t: "notice", text: `${client.name} claimed the pot — ${winnerSats} sats` });
          potLog(
            room,
            tipCollected ? "info" : "warn",
            `claimed · ${client.name} ${winnerSats} · tip ${tipSats}${tipCollected ? "" : " pending"} · fee ${feeSats}`,
          );
          console.log(
            `[event] ${room.name} pot ${room.potSats} sats → ${client.name} ${winnerSats} · tip ${tipSats}${tipCollected ? " collected" : " pending"} · fee ${feeSats}`,
          );
        } catch (err) {
          room.potClaimed = false; // payment failed — allow retry (tip already collected is skipped)
          potLog(room, "error", `claim failed: ${String(err?.message || err).slice(0, 160)}`);
          send(ws, { t: "payoutResult", ok: false, error: String(err?.message || err).slice(0, 140) });
        }
      })();
      return;
    }
    } catch (err) {
      console.error("[ws] uncaught handler error:", err?.message || err);
      logRoomError(
        `WS handler error${client ? ` · ${client.name}` : ""}: ${String(err?.message || err).slice(0, 160)}`,
        {
          kind: "ws-error",
          level: "error",
          room: client?.room,
          player: client?.name,
          playerId: client?.id,
        },
      );
      try {
        send(ws, { t: "error", message: "server error" });
      } catch {
        /* ignore */
      }
    }
  });

  ws.on("close", () => {
    endPadSocket(ws);
    if (spectator) {
      const room = rooms.get(spectator.room);
      room?.spectators?.delete(spectator.id);
      console.log(`[spectate] DEV left ${spectator.room}`);
      spectator = null;
      return;
    }
    if (!client) return;
    const room = rooms.get(client.room);
    if (!room) {
      client = null;
      return;
    }
    const leaving = client;
    client = null;
    void removeClientFromRoom(room, leaving, ws);
  });
});

setInterval(() => {
  const at = Date.now();
  for (const room of rooms.values()) {
    // Same 30Hz binary state for every room size (2 through 6) — keeps flowing
    // through the finished phase so remotes see finishers park instead of freezing.
    // ~218 B/frame × 30 × 6 clients ≈ 39 KB/s/room — fine for small lobbies.
    if ((room.phase !== "racing" && room.phase !== "finished") || room.clients.size === 0) continue;
    if (room.phase === "racing") {
      tickWreckFire(room, NET_TICK_MS);
      if (room.allWreckResetAt && Date.now() >= room.allWreckResetAt) runFieldReset(room);
    }
    const hasSpectators = (room.spectators?.size ?? 0) > 0;
    // Solo room: no remotes to feed — skip unless a DEV spectator needs the feed.
    if (room.clients.size <= 1 && !hasSpectators) continue;
    const raw = encodeStateBinary(roomPlayers(room), at, room.wreckedIds);
    if (room.clients.size > 1) {
      for (const c of room.clients.values()) {
        if (c.ws.readyState === 1) c.ws.send(raw);
      }
    }
    broadcastSpectators(room, raw);
  }
}, NET_TICK_MS);

// Event Mode: mock auto-pays after ~3s; live mode also polls Lightning mint
// quotes (Cashu POSTs land via /api/ecash/pay without polling).
setInterval(() => {
  if (!payments.settleIfPaid) return;
  for (const room of rooms.values()) {
    if (!room.isEvent || room.phase !== "lobby") continue;
    for (const [id, buyIn] of room.buyIns) {
      if (buyIn.paidAt > 0) continue;
      void payments.settleIfPaid(buyIn.paymentHash).then((settled) => {
        if (!settled || rooms.get(room.name) !== room) return;
        if (buyIn.paidAt > 0) return;
        markBuyInPaid(room, id, settled.netSats);
      }).catch((err) => {
        console.warn("[event] settleIfPaid failed:", err?.message || err);
        potLog(room, "warn", `Lightning settle poll failed: ${String(err?.message || err).slice(0, 160)}`);
      });
    }
  }
}, 2_000);

// Battle: unclaimed shares past the claim deadline → developer tip leftover.
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.isEvent || room.eventMode !== "battle" || room.phase !== "finished") continue;
    if (!room.battleClaimDeadline || now < room.battleClaimDeadline) continue;
    const n = abandonAllUnclaimedBattleShares(room, "claim-timeout");
    room.battleClaimDeadline = 0;
    if (n > 0) {
      void collectBattleLeftover(room).then(() => {
        if (rooms.get(room.name) !== room) return;
        const info = eventInfo(room);
        if (info) broadcast(room, { t: "eventUpdate", event: info });
        broadcast(room, {
          t: "notice",
          text: "Unclaimed battle shares went to the developer tip",
        });
      });
    }
  }
}, 15_000);

// Drop stale presence sessions periodically so GET stays fresh without heartbeats.
setInterval(() => {
  const next = prunePresence(presence);
  if (Object.keys(next.sessions).length !== Object.keys(presence.sessions).length) {
    recordPresenceSample(next);
    presence = savePresence(next);
  } else {
    presence = next;
  }
}, 15_000);

httpServer.listen(PORT, HOST, () => {
  ensurePlayersSeeded();
  console.log(
    `Sats Racer http://${HOST}:${PORT} (WS + /api/*${DIST_DIR ? ` + static ${STATIC_BASE || "/"}` : ""})`,
  );
  try {
    const stats = activityStats();
    console.log(`[activity] ${stats.count} entries · ${stats.path}`);
  } catch (err) {
    console.warn("[activity] boot check failed:", err?.message || err);
  }
  const fb = loadFeedback();
  console.log(`[feedback] ${fb.messages.length} messages · ${FEEDBACK_PATH}`);
  if (DATA_DIR === DIR && ON_RENDER) {
    console.warn(
      "[feedback] DATA_DIR unset — Render free disk wipes feedback.json on every deploy. " +
        "Attach a persistent disk and set DATA_DIR (e.g. /var/data), or rely on the Nostr relay mirror.",
    );
  }
  // Soft restore after ephemeral-disk redeploys (merge with existing file).
  void hydrateFeedbackFromBlob();
  void hydrateFriendRequestsFromBlob();
  // Rebuild the board from the relays on boot (redeploys wipe the disk cache),
  // then keep merging every 15 min so instances converge.
  void syncBoardFromRelays();
  setInterval(() => void syncBoardFromRelays(), BOARD_RELAY_REFRESH_MS).unref();
  setInterval(() => void hydrateFriendRequestsFromBlob(), BOARD_RELAY_REFRESH_MS).unref();
});
