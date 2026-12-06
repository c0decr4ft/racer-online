#!/usr/bin/env node
/**
 * Regression: direct WebRTC pose frames must drop non-finite floats.
 *
 * Bug: decodeDirectPose forwarded IEEE NaN/Infinity from peer data channels.
 * Those poses never hit server +msg.x||0 clamps. NaN x/z made
 * resolveRemoteCollisions write NaN into the local car (soft-lock mid-race);
 * Infinity heading hung wrapPi while-loops on the victim tab.
 *
 * Fix:
 * - src/net/poseMesh.ts decodeDirectPose rejects non-finite x/z/h/s
 * - src/game.ts resolveRemoteCollisions skips non-finite remote/local coords
 *
 * Run: node scripts/verify-direct-pose-finite.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/** Mirror of decodeDirectPose after the finite guard. */
function decodeDirectPose(buf) {
  if (buf.byteLength < 28) return null;
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  let end = 2;
  while (end < 10 && bytes[end] !== 0) end++;
  const id = String.fromCharCode(...bytes.subarray(2, end));
  if (!id) return null;
  const x = view.getFloat32(10, true);
  const z = view.getFloat32(14, true);
  const h = view.getFloat32(18, true);
  const s = view.getFloat32(22, true);
  if (![x, z, h, s].every(Number.isFinite)) return null;
  return {
    id,
    x,
    z,
    h,
    s,
    g: String.fromCharCode(bytes[26] || 49),
    lap: bytes[27] || 1,
  };
}

function encodePose({ id, x, z, h, s, g = "1", lap = 1 }, seq = 1) {
  const buf = new ArrayBuffer(30);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  view.setUint16(0, seq & 0xffff, true);
  const truncated = id.slice(0, 8);
  for (let i = 0; i < 8; i++) bytes[2 + i] = i < truncated.length ? truncated.charCodeAt(i) & 0xff : 0;
  view.setFloat32(10, x, true);
  view.setFloat32(14, z, true);
  view.setFloat32(18, h, true);
  view.setFloat32(22, s, true);
  bytes[26] = (g.charCodeAt(0) || 49) & 0xff;
  bytes[27] = Math.max(1, Math.min(99, lap | 0));
  return buf;
}

/** Pre-fix collision math: NaN dist fails both guards and poisons local. */
function resolveRemoteLegacy(player, remote) {
  const dx = remote.x - player.x;
  const dz = remote.z - player.z;
  const dist = Math.hypot(dx, dz);
  const min = 1.7 + 1.7;
  if (dist >= min || dist < 0.001) return player;
  const nx = dx / dist;
  const nz = dz / dist;
  const sep = Math.min(min - dist, 0.5);
  return { x: player.x - nx * sep, z: player.z - nz * sep };
}

/** Post-fix: skip non-finite coords. */
function resolveRemoteSafe(player, remote) {
  if (![remote.x, remote.z, player.x, player.z].every(Number.isFinite)) return player;
  return resolveRemoteLegacy(player, remote);
}

const poseSrc = readFileSync(join(root, "src/net/poseMesh.ts"), "utf8");
const gameSrc = readFileSync(join(root, "src/game.ts"), "utf8");

assert(
  /Number\.isFinite/.test(poseSrc) &&
    /!\[[^\]]*x[^\]]*z[^\]]*h[^\]]*s[^\]]*\]\.every\(Number\.isFinite\)/.test(poseSrc),
  "decodeDirectPose must reject non-finite x/z/h/s",
);

assert(
  /resolveRemoteCollisions[\s\S]*?Number\.isFinite[\s\S]*?continue/.test(gameSrc),
  "resolveRemoteCollisions must skip non-finite remote/local coords",
);

const good = decodeDirectPose(
  encodePose({ id: "ABCDEFGH", x: 12.5, z: -3.25, h: 0.4, s: 18 }),
);
assert(good != null && good.id === "ABCDEFGH", "finite pose decodes");
assert(Math.abs(good.x - 12.5) < 1e-5 && Math.abs(good.z + 3.25) < 1e-5, "finite coords preserved");

const nanX = decodeDirectPose(
  encodePose({ id: "ABCDEFGH", x: Number.NaN, z: 0, h: 0, s: 0 }),
);
assert(nanX === null, "NaN x must be rejected");

const nanZ = decodeDirectPose(
  encodePose({ id: "ABCDEFGH", x: 0, z: Number.NaN, h: 0, s: 0 }),
);
assert(nanZ === null, "NaN z must be rejected");

const infH = decodeDirectPose(
  encodePose({ id: "ABCDEFGH", x: 0, z: 0, h: Number.POSITIVE_INFINITY, s: 0 }),
);
assert(infH === null, "Infinity h must be rejected");

const infS = decodeDirectPose(
  encodePose({ id: "ABCDEFGH", x: 0, z: 0, h: 0, s: Number.NEGATIVE_INFINITY }),
);
assert(infS === null, "Infinity s must be rejected");

const player = { x: 0, z: 0 };
const poisoned = resolveRemoteLegacy(player, { x: Number.NaN, z: 0 });
assert(!Number.isFinite(poisoned.x) || !Number.isFinite(poisoned.z), "legacy path poisons local pose");

const safe = resolveRemoteSafe(player, { x: Number.NaN, z: 0 });
assert(safe.x === 0 && safe.z === 0, "safe path leaves local pose intact");

const nudged = resolveRemoteSafe({ x: 0, z: 0 }, { x: 0.5, z: 0 });
assert(Number.isFinite(nudged.x) && nudged.x < 0, "finite overlap still separates");

console.log("verify-direct-pose-finite: ok");
