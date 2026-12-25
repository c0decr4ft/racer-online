/**
 * Regression: burning remotes must ignore further pose pushes (WebRTC chase).
 * Mirrors RemotePlayer.push / setOnFire freeze contract without Three.js.
 * Run: node scripts/verify-wrecked-direct-pose-freeze.mjs
 */
import assert from "node:assert/strict";

/** Minimal stand-in for the wrecked push guard in src/net/client.ts. */
function makeRemote() {
  let wrecked = false;
  let latest = null;
  return {
    get wrecked() {
      return wrecked;
    },
    get latest() {
      return latest;
    },
    push(pose) {
      if (wrecked) return false;
      latest = { ...pose };
      return true;
    },
    setOnFire() {
      wrecked = true;
    },
  };
}

{
  const remote = makeRemote();
  assert.equal(remote.push({ x: 10, z: 20 }), true);
  assert.equal(remote.latest.x, 10);
  remote.setOnFire();
  assert.equal(remote.push({ x: 99, z: 99 }), false, "must reject moves after fire");
  assert.equal(remote.latest.x, 10, "frozen at pre-fire pose");
  assert.equal(remote.latest.z, 20);
}

{
  // Attacker chase pattern: many post-wreck pushes must not move the wreck.
  const remote = makeRemote();
  remote.push({ x: 0, z: 0 });
  remote.setOnFire();
  for (let i = 1; i <= 100; i++) {
    assert.equal(remote.push({ x: i, z: i }), false);
  }
  assert.deepEqual(remote.latest, { x: 0, z: 0 });
}

console.log("verify-wrecked-direct-pose-freeze: ok");
