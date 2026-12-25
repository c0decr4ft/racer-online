import * as THREE from "three";
import { createVehicle, disposeVehicleGroup, stripVehicleSpotLights } from "../car";
import type { VehicleKind } from "../garage";
import { VISUAL_RIDE_Y } from "../vehicle";
import {
  MAX_EXTRAPOLATE_MS,
  NET_TICK_MS,
  decodeStateBinary,
  type BattleCubeWire,
  type EventGameMode,
  type EventRoomInfo,
  type LobbyPhase,
  type NetVehicleKind,
  type NetWeatherMode,
  type PlayerPose,
  type PoseMotion,
  type RtcSignal,
  type ServerMsg,
} from "./protocol";
import { PoseMesh, type DirectPose } from "./poseMesh";
import { applyWireWeather, normalizeWeatherMode } from "../weather";
import { configuredApiBase, configuredWsUrl, sameOriginOnline } from "./onlineConfig";
import { WreckFire } from "../wreckFire";

type Snapshot = { at: number; pose: PlayerPose };

function normalizeWireRaceMode(raw: string | undefined | null): EventGameMode {
  const m = String(raw ?? "").toLowerCase();
  if (m === "battle") return "battle";
  return "race";
}

function poseKind(pose: PlayerPose): VehicleKind {
  return pose.kind === "bike" ? "bike" : "car";
}

function wrapPi(dh: number): number {
  while (dh > Math.PI) dh -= Math.PI * 2;
  while (dh < -Math.PI) dh += Math.PI * 2;
  return dh;
}

/** Keep yaw in [-π, π] so sparse samples don't lerp the long way around. */
function wrapHeading(h: number): number {
  return wrapPi(h);
}

/** Remote racer — buffered snapshot lerp for every lobby size (2–6). */
export class RemotePlayer {
  readonly id: string;
  name: string;
  kind: VehicleKind;
  mesh: THREE.Group;
  private buffer: Snapshot[] = [];
  private latest: Snapshot | null = null;
  /** EMA of arrival-gap deviation — drives the adaptive render delay. */
  private jitterMs = 0;
  private lastArrivalAt = 0;
  label: HTMLDivElement;
  private scene: THREE.Scene;
  private color: number;
  private accent: number;
  private readonly labelPoint = new THREE.Vector3();
  private labelX = Number.NaN;
  private labelY = Number.NaN;
  private labelVisible = true;
  private lean = 0;
  private lastUpdateAt = 0;
  /** Correction smoothing — display state + decaying error offset (anti-jerk). */
  private hasDisplay = false;
  private prevTX = 0;
  private prevTZ = 0;
  private prevTH = 0;
  private errX = 0;
  private errZ = 0;
  /** Easing state for the adaptive render delay (prevents rubber-banding). */
  private delaySmooth = 0;
  private fire: WreckFire | null = null;
  wrecked = false;

  constructor(pose: PlayerPose, scene: THREE.Scene, labelRoot: HTMLElement) {
    this.id = pose.id;
    this.name = pose.name;
    this.kind = poseKind(pose);
    this.color = pose.color;
    this.accent = pose.accent ?? 0xff3b2e;
    this.scene = scene;
    // No SpotLights — each client only renders its own local beams.
    this.mesh = createVehicle(
      this.kind,
      pose.color,
      Math.abs(pose.id.charCodeAt(0) % 90) + 10,
      this.accent,
    );
    stripVehicleSpotLights(this.mesh);
    this.mesh.position.set(pose.x, VISUAL_RIDE_Y, pose.z);
    this.mesh.rotation.y = pose.h;
    scene.add(this.mesh);

    this.label = document.createElement("div");
    this.label.className = "player-tag";
    this.label.textContent = pose.name;
    labelRoot.appendChild(this.label);

    this.push(pose, performance.now());
  }

  /** Latest reported lap (current lap number, 1-based like the local HUD). */
  get lap(): number | undefined {
    return this.latest?.pose.lap;
  }

  /** Measured snapshot arrival jitter (EMA, ms) — net-smoothness diagnostic. */
  get jitter(): number {
    return this.jitterMs;
  }

  private rebuildMesh(kind: VehicleKind, color: number, accent: number) {
    const keepFire = this.wrecked;
    this.clearFire();
    this.scene.remove(this.mesh);
    disposeVehicleGroup(this.mesh);
    this.mesh = createVehicle(kind, color, Math.abs(this.id.charCodeAt(0) % 90) + 10, accent);
    stripVehicleSpotLights(this.mesh);
    this.scene.add(this.mesh);
    this.kind = kind;
    this.color = color;
    this.accent = accent;
    if (keepFire) this.setOnFire();
  }

  private applyMeta(pose: PlayerPose) {
    if (pose.name !== this.name) {
      this.name = pose.name;
      this.label.textContent = pose.name;
    }
    const nextKind = poseKind(pose);
    const nextColor = pose.color ?? this.color;
    const nextAccent = pose.accent ?? this.accent;
    if (nextKind !== this.kind || nextColor !== this.color || nextAccent !== this.accent) {
      this.rebuildMesh(nextKind, nextColor, nextAccent);
    }
  }

  push(pose: PlayerPose, at = performance.now()) {
    this.applyMeta(pose);
    // Burning wrecks stay put. Direct WebRTC poses bypass the server's wreck
    // freeze; accepting them would let a wrecked peer chase living cars and
    // ignite the field via client fire-spread.
    if (this.wrecked) return;
    // Measure arrival jitter for the adaptive render delay (push ≈ receipt time)
    const now = performance.now();
    if (this.lastArrivalAt > 0) {
      const dev = Math.abs(now - this.lastArrivalAt - NET_TICK_MS);
      this.jitterMs += (dev - this.jitterMs) * 0.15;
    }
    this.lastArrivalAt = now;
    const snap: Snapshot = {
      at,
      pose: { ...pose, h: wrapHeading(pose.h) },
    };
    this.latest = snap;
    const buf = this.buffer;
    const last = buf[buf.length - 1];
    if (last) {
      // Reject stale/out-of-order arrivals. Before, near-simultaneous packets
      // OVERWROTE the newest buffer entry with the older pose — yanking the
      // newest lerp target backwards (visible micro-jump every few frames).
      if (at <= last.at) return;
    }
    buf.push(snap);
    // ~0.6s at 60Hz — enough history for jitter without unbounded growth.
    const cutoff = at - 1000;
    while (buf.length > 40 || (buf.length > 2 && buf[0]!.at < cutoff)) buf.shift();
  }

  /** Immediately place a remote (used once for the synchronized starting grid). */
  snap(pose: PlayerPose, at = performance.now()) {
    this.applyMeta(pose);
    const normalized = { ...pose, h: wrapHeading(pose.h) };
    const snap: Snapshot = { at, pose: normalized };
    this.buffer = [snap];
    this.latest = snap;
    this.hasDisplay = false;
    this.errX = this.errZ = 0;
    this.mesh.position.set(normalized.x, VISUAL_RIDE_Y, normalized.z);
    this.mesh.rotation.y = normalized.h;
    this.mesh.rotation.z = 0;
  }

  /**
   * Lerp between buffered server snapshots (same path for 2–6 players).
   * Renders slightly in the past; extrapolates along heading/speed when late.
   */
  update(now: number, camera: THREE.Camera, viewportWidth: number, viewportHeight: number) {
    const buf = this.buffer;
    if (buf.length === 0) return;

    const dt = this.lastUpdateAt > 0 ? Math.min(0.05, (now - this.lastUpdateAt) / 1000) : 0;
    this.lastUpdateAt = now;

    // Burning wrecks stay put — don't interpolate/extrapolate leftover motion.
    if (this.wrecked && this.latest) {
      const p = this.latest.pose;
      this.mesh.position.set(p.x, VISUAL_RIDE_Y, p.z);
      this.mesh.rotation.y = p.h;
      this.mesh.rotation.z = 0;
      this.fire?.update(dt);
      this.updateLabel(camera, viewportWidth, viewportHeight);
      return;
    }

    this.fire?.update(dt);

    // Adaptive jitter buffer: on good links stay tight; on hitchy/asymmetric
    // links (fast PC ↔ slow PC) widen so sparse poses still lerp smoothly.
    const minDelay = NET_TICK_MS * 3;
    const interpDelay = THREE.MathUtils.clamp(minDelay + this.jitterMs * 2, minDelay, 160);
    // Ease the delay (~2.5 Hz): otherwise every jitter EMA wobble re-times the
    // render point and the remote visibly rubber-bands.
    if (this.delaySmooth === 0) this.delaySmooth = interpDelay;
    if (dt > 0) this.delaySmooth += (interpDelay - this.delaySmooth) * Math.min(1, dt * 2.5);
    const renderAt = now - this.delaySmooth;
    let x: number;
    let z: number;
    let h: number;
    let s: number;
    let turnRate = 0;

    if (buf.length === 1) {
      const only = buf[0]!;
      x = only.pose.x;
      z = only.pose.z;
      h = only.pose.h;
      s = only.pose.s;
    } else if (renderAt <= buf[0]!.at) {
      const a = buf[0]!;
      x = a.pose.x;
      z = a.pose.z;
      h = a.pose.h;
      s = a.pose.s;
    } else {
      const newest = buf[buf.length - 1]!;
      if (renderAt >= newest.at) {
        const prev = buf[buf.length - 2]!;
        const span = Math.max(1, newest.at - prev.at);
        const extrapMs = Math.min(MAX_EXTRAPOLATE_MS, renderAt - newest.at);
        const extrapSec = extrapMs / 1000;
        const spanSec = span / 1000;
        // Ease speed off while coasting — corrections arrive smaller.
        const dampedS = newest.pose.s * Math.max(0.25, Math.exp(-extrapSec / 0.45));
        const hx = Math.sin(newest.pose.h);
        const hz = Math.cos(newest.pose.h);
        x = newest.pose.x + hx * dampedS * extrapSec;
        z = newest.pose.z + hz * dampedS * extrapSec;
        const dh = wrapPi(newest.pose.h - prev.pose.h);
        turnRate = THREE.MathUtils.clamp(dh / spanSec, -2.2, 2.2);
        h = wrapHeading(newest.pose.h + turnRate * extrapSec);
        s = dampedS;
      } else {
        let i = 0;
        while (i < buf.length - 2 && buf[i + 1]!.at < renderAt) i++;
        const a = buf[i]!;
        const b = buf[i + 1]!;
        const span = Math.max(1, b.at - a.at);
        const t = THREE.MathUtils.clamp((renderAt - a.at) / span, 0, 1);
        // Linear in time — keeps constant-speed coasts even; 60Hz keeps turns smooth.
        x = a.pose.x + (b.pose.x - a.pose.x) * t;
        z = a.pose.z + (b.pose.z - a.pose.z) * t;
        const dh = wrapPi(b.pose.h - a.pose.h);
        h = wrapHeading(a.pose.h + dh * t);
        s = a.pose.s + (b.pose.s - a.pose.s) * t;
        turnRate = dh / (span / 1000);
      }
    }

    // Correction smoothing on POSITION only. Heading error offsets made remotes
    // crab / drive sideways after a late packet — yaw follows network samples.
    if (!this.hasDisplay) {
      this.prevTX = x;
      this.prevTZ = z;
      this.prevTH = h;
      this.hasDisplay = true;
    } else {
      const stepX = x - this.prevTX;
      const stepZ = z - this.prevTZ;
      const step = Math.hypot(stepX, stepZ);
      const stepH = wrapPi(h - this.prevTH);
      const expectStep = Math.max(0.4, Math.abs(s) * dt * 2.5 + 0.2);
      if (step > 12 || Math.abs(stepH) > 1.4) {
        this.errX = this.errZ = 0;
      } else if (step > expectStep) {
        this.errX -= stepX;
        this.errZ -= stepZ;
        const cap = 4;
        this.errX = THREE.MathUtils.clamp(this.errX, -cap, cap);
        this.errZ = THREE.MathUtils.clamp(this.errZ, -cap, cap);
      }
      this.prevTX = x;
      this.prevTZ = z;
      this.prevTH = h;
    }
    if (dt > 0) {
      const decay = Math.exp(-dt / 0.2);
      this.errX *= decay;
      this.errZ *= decay;
      if (Math.abs(this.errX) < 0.005) this.errX = 0;
      if (Math.abs(this.errZ) < 0.005) this.errZ = 0;
    }
    const dispX = x + this.errX;
    const dispZ = z + this.errZ;
    // Face travel when the nose is badly off the direction the car is actually
    // moving. A small slip stays (drift), a sideways or backwards nose gets
    // pulled back onto the velocity without locking perfectly to it.
    let dispH = h;
    if (this.hasDisplay && Math.abs(s) > 6) {
      const moveX = dispX - this.mesh.position.x;
      const moveZ = dispZ - this.mesh.position.z;
      const moveLen = Math.hypot(moveX, moveZ);
      if (moveLen > 0.05) {
        const moveH = Math.atan2(moveX / moveLen, moveZ / moveLen);
        const align = wrapPi(moveH - h);
        const slip = this.kind === "bike" ? 0.5 : 0.32;
        if (Math.abs(align) > slip) {
          dispH = wrapHeading(moveH - Math.sign(align) * slip);
        }
      }
    }

    const targetLean =
      this.kind === "bike"
        ? THREE.MathUtils.clamp(-Math.atan((Math.abs(s) * turnRate) / 9.81) * 0.72, -0.42, 0.42)
        : 0;
    if (dt > 0) {
      const k = 1 - Math.exp(-14 * dt);
      this.lean += (targetLean - this.lean) * k;
    } else {
      this.lean = targetLean;
    }

    // Direct sample — no exponential chase on pose (that read as laggy remotes).
    this.mesh.position.set(dispX, VISUAL_RIDE_Y, dispZ);
    this.mesh.rotation.order = "YXZ";
    this.mesh.rotation.y = dispH;
    this.mesh.rotation.x = 0;
    this.mesh.rotation.z = this.kind === "bike" ? this.lean : 0;

    // Spin wheels from interpolated speed so remotes don't look frozen/stuttery.
    if (dt > 0 && Math.abs(s) > 0.05) {
      const spinners = this.mesh.userData.spinners as THREE.Group[] | undefined;
      const radius = (this.mesh.userData.wheelRadius as number) || 0.38;
      if (spinners) {
        const spin = (s * dt) / radius;
        for (const spinner of spinners) spinner.rotateX(-spin);
      }
    }

    // Project name tag
    this.updateLabel(camera, viewportWidth, viewportHeight);
  }

  setOnFire() {
    if (this.wrecked && this.fire) return;
    this.wrecked = true;
    this.mesh.frustumCulled = false;
    this.fire ??= new WreckFire(this.mesh, this.scene);
    this.hasDisplay = false;
    this.errX = this.errZ = 0;
    if (this.latest) {
      const p = this.latest.pose;
      this.mesh.position.set(p.x, VISUAL_RIDE_Y, p.z);
      this.mesh.rotation.y = p.h;
      this.mesh.rotation.z = 0;
    }
  }

  clearFire() {
    this.wrecked = false;
    this.fire?.dispose();
    this.fire = null;
  }

  private updateLabel(camera: THREE.Camera, viewportWidth: number, viewportHeight: number) {
    const v = this.labelPoint.set(this.mesh.position.x, 2.2, this.mesh.position.z).project(camera);
    if (v.z > 1) {
      if (this.labelVisible) {
        this.label.style.display = "none";
        this.labelVisible = false;
      }
    } else {
      if (!this.labelVisible) {
        this.label.style.display = "block";
        this.labelVisible = true;
      }
      const lx = Math.round((v.x * 0.5 + 0.5) * viewportWidth);
      const ly = Math.round((-v.y * 0.5 + 0.5) * viewportHeight);
      if (lx !== this.labelX || ly !== this.labelY) {
        this.label.style.transform = `translate(-50%, -100%) translate(${lx}px, ${ly}px)`;
        this.labelX = lx;
        this.labelY = ly;
      }
    }
  }

  dispose(scene: THREE.Scene) {
    this.clearFire();
    scene.remove(this.mesh);
    disposeVehicleGroup(this.mesh);
    this.label.remove();
  }
}

export type WelcomeInfo = {
  id: string;
  room: string;
  players: PlayerPose[];
  you: PlayerPose;
  hostId: string;
  trackId: string;
  kind: NetVehicleKind;
  weather: NetWeatherMode;
  maxPlayers: number;
  phase: LobbyPhase;
  raceMode?: EventGameMode;
  spectator?: boolean;
  spectateTargetId?: string;
};

export type NetHandlers = {
  onWelcome: (info: WelcomeInfo) => void;
  onJoin: (player: PlayerPose) => void;
  onLeave: (id: string, hostId?: string) => void;
  onClosed: (reason: string) => void;
  onNotice: (text: string) => void;
  onLobby: (info: {
    players: PlayerPose[];
    trackId: string;
    kind: NetVehicleKind;
    weather: NetWeatherMode;
    hostId: string;
    maxPlayers: number;
    raceMode?: EventGameMode;
  }) => void;
  onStart: (
    at: number,
    trackId: string,
    kind: NetVehicleKind,
    weather: NetWeatherMode,
    battleCubes?: BattleCubeWire[],
  ) => void;
  /** Event Mode Battle — a money cube was collected. */
  onCubeTaken: (info: {
    cubeId: number;
    byId: string;
    byName: string;
    sats: number;
    earnings: number;
    battleEarnings: Record<string, number>;
  }) => void;
  /** Event Mode Battle — a wrecked racer's haul was dropped as new cubes. */
  onCubesDropped: (info: {
    fromId: string;
    fromName: string;
    haulSats: number;
    cubes: BattleCubeWire[];
    battleEarnings: Record<string, number>;
  }) => void;
  /** Event Mode — your buy-in payment request (creqA) and optional Lightning invoice. */
  onEventInvoice: (
    paymentRequest: string,
    amountSats: number,
    mock: boolean,
    buyInSats?: number,
    feeSats?: number,
    bolt11?: string,
  ) => void;
  /** Event Mode — pot claim result; `token` is the cashuA payout to claim in cashu.me. */
  onPayoutResult: (result: {
    ok: boolean;
    token?: string;
    winnerSats?: number;
    tipSats?: number;
    feeSats?: number;
    tipCollected?: boolean;
    mock?: boolean;
    error?: string;
  }) => void;
  /** Event Mode — lobby buy-in refund after leave (Cashu token). */
  onBuyInRefund?: (result: {
    ok: boolean;
    token?: string;
    sats?: number;
    mock?: boolean;
    error?: string;
  }) => void;
  /** Event Mode — pot/fee/claimable patch without a new raceResult. */
  onEventUpdate?: (event: EventRoomInfo) => void;
  /** A driver crashed — they burn in place instead of resetting the field. */
  onWrecked: (id: string, name: string) => void;
  /** Every racer is on fire — shared grid restart. */
  onFieldReset: () => void;
  onRaceResult: (
    winnerId: string,
    winnerName: string,
    timeMs: number,
    trackOptions: string[],
    voteEndsAt: number,
  ) => void;
  onVoteUpdate: (votes: Record<string, number>, received: number, total: number) => void;
  onVoteResult: (trackId: string) => void;
  /** `at` is local performance.now()-space time for the snapshot (clock-synced). */
  onState: (players: PlayerPose[], at: number) => void;
  /** One racer's position from the direct channel. Does not remove other cars. */
  onPeerPose: (player: PlayerPose, at: number) => void;
  onError: (message: string) => void;
  onStatus: (text: string) => void;
};

export type RoomConnectOpts = {
  name: string;
  room: string;
  password?: string;
  /** Host-only on create — ignored for join (server forces room kind). */
  kind?: NetVehicleKind;
  /** Host-only on create — room weather for every racer. */
  weather?: NetWeatherMode;
  color?: number;
  accent?: number;
  maxPlayers?: number;
  trackId?: string;
  /** Nostr identity (64-hex pubkey) — rides along to lobbies/leaderboards. */
  pubkey?: string;
  /** Event Mode (host, on create): buy-in per racer in sats. */
  eventBuyInSats?: number;
  /** Event Mode (host): race (default) or battle. */
  eventGameMode?: EventGameMode;
  /** True when joining via Event Mode — server rejects cross-type joins. */
  eventMode?: boolean;
  mode: "create" | "join" | "spectate";
  /** DEV spectate — signed auth event (kind 30078). */
  event?: unknown;
  /** DEV spectate — preferred racer id (or name fallback on server). */
  targetId?: string;
};

export class NetClient {
  private ws: WebSocket | null = null;
  private myId = "";
  /** Wall-clock of the last pose uplink (steadier than a dt accumulator). */
  private lastPoseAt = 0;
  /** Latest local pose — pumped at 30Hz even if the render loop is hitching. */
  private pendingPose: {
    x: number;
    z: number;
    h: number;
    s: number;
    g: string;
    lap: number;
  } | null = null;
  private posePumpTimer: ReturnType<typeof setInterval> | null = null;
  private pingAt = 0;
  private handlers: NetHandlers;
  private pending: RoomConnectOpts | null = null;
  /** Identity/cosmetics for binary state frames (motion-only downlink). */
  private roster = new Map<string, PlayerPose>();
  /** localNow ≈ serverAt + clockOffset (EMA). */
  private clockOffset = 0;
  private clockReady = false;
  latency = 0;
  connected = false;
  /** DEV live spectate — no pose uplink / no racer slot. */
  spectator = false;
  /** Preferred chase-cam target from the DEV live feed. */
  spectateTargetId = "";
  room = "";
  hostId = "";
  trackId = "";
  /** Room vehicle class — set by host at create, forced for everyone. */
  kind: NetVehicleKind = "car";
  /** Room weather — set by host at create, forced for everyone. */
  weather: NetWeatherMode = "dry";
  maxPlayers = 8;
  phase: LobbyPhase | "" = "";
  /** Room race rules — race / battle. */
  raceMode: EventGameMode = "race";
  /** Event Mode room state — null in normal rooms. */
  event: EventRoomInfo | null = null;
  /** Event Mode — this client's own buy-in (Cashu creqA + optional Lightning invoice). */
  myBuyIn: {
    paymentRequest: string;
    bolt11?: string;
    amountSats: number;
    buyInSats?: number;
    feeSats?: number;
  } | null = null;
  /** Bumps on each connect/disconnect so stale socket handlers are ignored. */
  private connGen = 0;
  /** Lobby/race ping loop — keeps a live latency reading even outside races. */
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  /** Direct pose channels. Null until the room welcome arrives. */
  private poseMesh: PoseMesh | null = null;
  /** Signals that arrived before this client knew its own id. */
  private pendingRtc: { from: string; signal: RtcSignal }[] = [];
  private finishSent = false;
  /** Resolves an in-flight leave→buyInRefund wait (lobby paid leave). */
  private refundWait: {
    resolve: (result: {
      ok: boolean;
      token?: string;
      sats?: number;
      mock?: boolean;
      error?: string;
    } | null) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  constructor(handlers: NetHandlers) {
    this.handlers = handlers;
  }

  private rememberPlayers(players: PlayerPose[]) {
    for (const p of players) this.roster.set(p.id, { ...p });
  }

  private rememberPlayer(player: PlayerPose) {
    this.roster.set(player.id, { ...player });
  }

  /** Map server wall-clock `at` into performance.now() space. */
  private localStamp(serverAt: number, recvNow: number): number {
    if (!Number.isFinite(serverAt) || serverAt <= 0) return recvNow;
    const sample = recvNow - serverAt;
    if (!this.clockReady) {
      this.clockOffset = sample;
      this.clockReady = true;
    } else {
      // Slow, clamped convergence: latency spikes used to yank the offset by
      // up to ~10ms per packet — every remote's render timeline lurched with
      // it (whole-pack micro-jump). Cap each packet's adjustment to ~1.5ms;
      // it still converges (a tick is ~22 packets) without timeline churn.
      const err = sample - this.clockOffset;
      this.clockOffset += THREE.MathUtils.clamp(err * (Math.abs(err) > 40 ? 0.2 : 0.06), -1.5, 1.5);
    }
    return serverAt + this.clockOffset;
  }

  private posesFromMotions(motions: PoseMotion[]): PlayerPose[] {
    const kind = this.kind;
    const out: PlayerPose[] = [];
    for (const m of motions) {
      const meta = this.roster.get(m.id);
      const pose: PlayerPose = {
        id: m.id,
        name: meta?.name ?? "RACER",
        color: meta?.color ?? 0xe4eaf2,
        accent: meta?.accent,
        kind: meta?.kind ?? kind,
        pubkey: meta?.pubkey,
        x: m.x,
        z: m.z,
        h: m.h,
        s: m.s,
        g: m.g,
        lap: m.lap,
        wrecked: m.wrecked,
      };
      this.roster.set(m.id, pose);
      out.push(pose);
    }
    return out;
  }

  private emitState(players: PlayerPose[], at: number) {
    this.rememberPlayers(players);
    this.handlers.onState(players, at);
  }

  /** True when this racer's car is arriving on the direct channel right now. */
  peerPoseFresh(id: string): boolean {
    return this.poseMesh?.fresh(id, performance.now()) ?? false;
  }

  private ensurePoseMesh() {
    if (this.poseMesh || this.spectator) return;
    this.poseMesh = new PoseMesh(
      (to, signal) => this.sendRtc(to, signal),
      (pose, at) => this.emitDirectPose(pose, at),
    );
  }

  private syncPosePeers() {
    if (this.spectator || !this.myId) return;
    this.ensurePoseMesh();
    this.poseMesh?.setSelf(this.myId);
    this.poseMesh?.sync(this.roster.keys());
    this.flushPendingRtc();
  }

  private closePoseMesh() {
    this.poseMesh?.close();
    this.poseMesh = null;
  }

  private flushPendingRtc() {
    if (!this.myId || !this.poseMesh) return;
    const queued = this.pendingRtc.splice(0);
    for (const item of queued) this.poseMesh.handleSignal(item.from, item.signal);
  }

  private sendRtc(to: string, signal: RtcSignal) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ t: "rtc", to, signal }));
  }

  private emitDirectPose(pose: DirectPose, at: number) {
    const full = this.posesFromMotions([pose])[0];
    if (!full || full.id === this.myId) return;
    this.handlers.onPeerPose(full, at);
  }

  createRoom(opts: Omit<RoomConnectOpts, "mode">) {
    // Cache host choice immediately — welcome/start must not fall back to dry.
    this.weather = normalizeWeatherMode(opts.weather);
    this.connect({ ...opts, mode: "create" });
  }

  joinRoom(opts: Omit<RoomConnectOpts, "mode" | "maxPlayers" | "trackId" | "kind" | "weather">) {
    this.connect({ ...opts, mode: "join" });
  }

  /** DEV-only — attach to a live room as a spectator (signed auth event). */
  spectateRoom(opts: { room: string; targetId?: string; event: unknown }) {
    this.connect({
      name: "DEV",
      room: opts.room,
      targetId: opts.targetId,
      event: opts.event,
      mode: "spectate",
    });
  }

  private connect(opts: RoomConnectOpts) {
    this.disconnect();
    this.pending = opts;
    const gen = ++this.connGen;

    const proto = location.protocol === "https:" ? "wss" : "ws";
    const local =
      location.hostname === "localhost" || location.hostname === "127.0.0.1";
    // Prefer dedicated WS port in local dev (avoids flaky Vite HMR proxy upgrades)
    const direct = local ? `${proto}://${location.hostname}:8787` : null;
    const proxied = local ? `${proto}://${location.host}/ws` : null;
    const hosted = configuredWsUrl();
    // Derive WS from API host when only apiBase is configured (Pages → cloud server).
    let fromApi: string | null = null;
    const api = configuredApiBase() || sameOriginOnline()?.apiBase || null;
    if (!hosted && api) {
      try {
        const u = new URL(api, location.href);
        fromApi = `${u.protocol === "https:" ? "wss:" : "ws:"}//${u.host}`;
      } catch {
        fromApi = null;
      }
    }
    const sameOrigin = sameOriginOnline()?.wsUrl ?? null;
    const url = hosted || fromApi || sameOrigin || direct || proxied;
    if (!url) {
      this.handlers.onStatus("Sats Racer server not configured — multiplayer needs a hosted game server");
      this.handlers.onError("Sats Racer server not configured");
      return;
    }

    const status =
      opts.mode === "create"
        ? "Creating room…"
        : opts.mode === "spectate"
          ? "Joining live feed…"
          : "Joining room…";
    this.handlers.onStatus(status);
    this.openSocket(url, opts, proxied && proxied !== url ? proxied : null, gen);
  }

  private openSocket(
    url: string,
    opts: RoomConnectOpts,
    fallback: string | null,
    gen: number,
  ) {
    if (gen !== this.connGen) return;
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    let settled = false;

    ws.onopen = () => {
      if (gen !== this.connGen || this.ws !== ws) {
        ws.close();
        return;
      }
      settled = true;
      this.connected = true;
      const status =
        opts.mode === "create"
          ? "Creating room…"
          : opts.mode === "spectate"
            ? "Joining live feed…"
            : "Joining room…";
      this.handlers.onStatus(status);
      const payload =
        opts.mode === "create"
          ? {
              t: "create" as const,
              name: opts.name,
              room: opts.room || "circuit",
              password: opts.password ?? "",
              maxPlayers: opts.maxPlayers,
              trackId: opts.trackId,
              kind: opts.kind === "bike" ? "bike" : "car",
              weather: normalizeWeatherMode(opts.weather),
              color: opts.color,
              accent: opts.accent,
              pubkey: opts.pubkey,
              event: opts.eventBuyInSats
                ? {
                    buyInSats: opts.eventBuyInSats,
                    mode: opts.eventGameMode === "battle" ? ("battle" as const) : ("race" as const),
                  }
                : undefined,
            }
          : opts.mode === "spectate"
            ? {
                t: "spectate" as const,
                room: opts.room || "circuit",
                targetId: opts.targetId || "",
                event: opts.event,
              }
            : {
              t: "join" as const,
              name: opts.name,
              room: opts.room || "circuit",
              password: opts.password ?? "",
              color: opts.color,
              accent: opts.accent,
              pubkey: opts.pubkey,
              event: opts.eventMode || undefined,
            };
      ws.send(JSON.stringify(payload));
      this.pingAt = performance.now();
      ws.send(JSON.stringify({ t: "ping", n: this.pingAt }));
      // Keep pinging while connected so the lobby shows a live ping, not just races.
      this.startPingLoop(ws, gen);
    };

    ws.onmessage = (ev) => {
      if (gen !== this.connGen || this.ws !== ws) return;
      const recvNow = performance.now();

      // Hot path: compact binary state (2–6 players, same encoder).
      if (ev.data instanceof ArrayBuffer) {
        const decoded = decodeStateBinary(ev.data);
        if (!decoded) return;
        const at = this.localStamp(decoded.at, recvNow);
        this.emitState(this.posesFromMotions(decoded.motions), at);
        return;
      }

      let msg: ServerMsg;
      try {
        msg = JSON.parse(String(ev.data)) as ServerMsg;
      } catch {
        return;
      }

      if (msg.t === "welcome") {
        this.myId = msg.id;
        this.room = msg.room;
        this.hostId = msg.hostId;
        this.trackId = msg.trackId;
        this.kind = msg.kind === "bike" ? "bike" : "car";
        this.weather = applyWireWeather(msg.weather, this.weather);
        this.maxPlayers = msg.maxPlayers;
        this.phase = msg.phase;
        this.event = msg.event ?? null;
        this.raceMode = normalizeWireRaceMode(msg.raceMode ?? msg.event?.mode);
        this.spectator = !!msg.spectator;
        this.spectateTargetId = msg.spectateTargetId || "";
        this.myBuyIn = null;
        this.pending = null;
        this.roster.clear();
        this.clockReady = false;
        this.rememberPlayers(msg.players);
        this.rememberPlayer(msg.you);
        this.syncPosePeers();
        this.handlers.onStatus(
          this.spectator ? `Watching · ${msg.room}` : `Lobby · ${msg.room}`,
        );
        this.handlers.onWelcome({
          id: msg.id,
          room: msg.room,
          players: msg.players,
          you: msg.you,
          hostId: msg.hostId,
          trackId: msg.trackId,
          kind: this.kind,
          weather: this.weather,
          maxPlayers: msg.maxPlayers,
          phase: msg.phase,
          raceMode: this.raceMode,
          spectator: this.spectator,
          spectateTargetId: this.spectateTargetId || undefined,
        });
      } else if (msg.t === "join") {
        this.rememberPlayer(msg.player);
        this.syncPosePeers();
        this.handlers.onJoin(msg.player);
      } else if (msg.t === "leave") {
        if (msg.hostId) this.hostId = msg.hostId;
        this.roster.delete(msg.id);
        this.syncPosePeers();
        this.handlers.onLeave(msg.id, msg.hostId);
      } else if (msg.t === "rtc") {
        if (!this.myId) {
          this.pendingRtc.push({ from: msg.from, signal: msg.signal });
          return;
        }
        this.ensurePoseMesh();
        this.poseMesh?.setSelf(this.myId);
        this.poseMesh?.handleSignal(msg.from, msg.signal);
      } else if (msg.t === "closed") {
        this.handlers.onClosed(msg.reason || "The host left — room closed");
        this.disconnect();
      } else if (msg.t === "notice") {
        this.handlers.onNotice(msg.text);
      } else if (msg.t === "lobby") {
        this.hostId = msg.hostId;
        this.trackId = msg.trackId;
        this.kind = msg.kind === "bike" ? "bike" : "car";
        this.weather = applyWireWeather(msg.weather, this.weather);
        this.maxPlayers = msg.maxPlayers;
        this.event = msg.event ?? null;
        this.raceMode = normalizeWireRaceMode(msg.raceMode ?? msg.event?.mode ?? this.raceMode);
        this.roster.clear();
        this.rememberPlayers(msg.players);
        this.syncPosePeers();
        this.handlers.onLobby({ ...msg, weather: this.weather, raceMode: this.raceMode });
      } else if (msg.t === "start") {
        this.phase = "racing";
        this.finishSent = false;
        this.trackId = msg.trackId;
        this.kind = msg.kind === "bike" ? "bike" : "car";
        this.weather = applyWireWeather(msg.weather, this.weather);
        this.handlers.onStart(msg.at, msg.trackId, this.kind, this.weather, msg.battleCubes);
      } else if (msg.t === "cubeTaken") {
        if (this.event) {
          this.event = {
            ...this.event,
            battleEarnings: msg.battleEarnings,
          };
        }
        this.handlers.onCubeTaken({
          cubeId: msg.cubeId,
          byId: msg.byId,
          byName: msg.byName,
          sats: msg.sats,
          earnings: msg.earnings,
          battleEarnings: msg.battleEarnings,
        });
      } else if (msg.t === "cubesDropped") {
        if (this.event) {
          this.event = {
            ...this.event,
            battleEarnings: msg.battleEarnings,
          };
        }
        this.handlers.onCubesDropped({
          fromId: msg.fromId,
          fromName: msg.fromName,
          haulSats: msg.haulSats,
          cubes: msg.cubes ?? [],
          battleEarnings: msg.battleEarnings,
        });
      } else if (msg.t === "wrecked") {
        this.handlers.onWrecked(msg.id, msg.name);
      } else if (msg.t === "fieldReset") {
        this.finishSent = false;
        this.handlers.onFieldReset();
      } else if (msg.t === "raceResult") {
        this.phase = "finished";
        if (msg.event !== undefined) this.event = msg.event;
        this.handlers.onRaceResult(
          msg.winnerId,
          msg.winnerName,
          msg.timeMs,
          msg.trackOptions,
          msg.voteEndsAt,
        );
      } else if (msg.t === "voteUpdate") {
        this.handlers.onVoteUpdate(msg.votes, msg.received, msg.total);
      } else if (msg.t === "voteResult") {
        this.phase = "starting";
        this.handlers.onVoteResult(msg.trackId);
      } else if (msg.t === "state") {
        // Legacy JSON state fallback (older servers).
        const at = this.localStamp(msg.at ?? 0, recvNow);
        this.emitState(msg.players, at);
      } else if (msg.t === "eventInvoice") {
        this.myBuyIn = {
          paymentRequest: msg.paymentRequest,
          bolt11: msg.bolt11,
          amountSats: msg.amountSats,
          buyInSats: msg.buyInSats,
          feeSats: msg.feeSats,
        };
        // The invoice carries the room's per-buy-in mint fee — keep the shared
        // event state in sync so the lobby banner can show it immediately.
        if (this.event && msg.feeSats != null) this.event.feeSats = msg.feeSats;
        this.handlers.onEventInvoice(
          msg.paymentRequest,
          msg.amountSats,
          !!msg.mock,
          msg.buyInSats,
          msg.feeSats,
          msg.bolt11,
        );
      } else if (msg.t === "payoutResult") {
        this.handlers.onPayoutResult({
          ok: msg.ok,
          token: msg.token,
          winnerSats: msg.winnerSats,
          tipSats: msg.tipSats,
          feeSats: msg.feeSats,
          tipCollected: msg.tipCollected,
          mock: msg.mock,
          error: msg.error,
        });
      } else if (msg.t === "buyInRefund") {
        const result = {
          ok: msg.ok,
          token: msg.token,
          sats: msg.sats,
          mock: msg.mock,
          error: msg.error,
        };
        if (this.refundWait) {
          clearTimeout(this.refundWait.timer);
          const wait = this.refundWait;
          this.refundWait = null;
          wait.resolve(result);
        }
        this.handlers.onBuyInRefund?.(result);
      } else if (msg.t === "eventUpdate") {
        if (msg.event) this.event = msg.event;
        this.handlers.onEventUpdate?.(msg.event);
      } else if (msg.t === "pong") {
        this.latency = Math.max(0, performance.now() - msg.n);
      } else if (msg.t === "error") {
        this.handlers.onError(msg.message);
        this.handlers.onStatus(msg.message);
        // Admit failures (no welcome yet) drop the socket. In-lobby errors
        // (buy-in wait, token reject, invoice retry, …) must stay connected.
        if (!this.myId) this.softClose(ws, gen);
      }
    };

    ws.onclose = () => {
      if (gen !== this.connGen || this.ws !== ws) return;
      this.connected = false;
      this.ws = null;
      if (!settled && fallback && this.pending) {
        this.handlers.onStatus("Retrying via proxy…");
        this.openSocket(fallback, this.pending, null, gen);
        return;
      }
      // Intentional leave / softClose already cleared pending + ids
      if (!this.myId && !this.pending) return;
      this.myId = "";
      this.hostId = "";
      this.phase = "";
      this.pending = null;
      this.handlers.onStatus("Disconnected");
    };

    ws.onerror = () => {
      if (gen !== this.connGen || this.ws !== ws) return;
      if (!settled && fallback) return; // onclose will retry
      this.handlers.onStatus("Connection failed — run npm start");
    };
  }

  /** Close a failed admit without bumping connGen or shouting Disconnected. */
  private softClose(ws: WebSocket, gen: number) {
    if (gen !== this.connGen) return;
    this.stopPingLoop();
    this.stopPosePump();
    this.closePoseMesh();
    this.pendingRtc.length = 0;
    this.pendingPose = null;
    this.connected = false;
    this.ws = null;
    this.pending = null;
    this.myId = "";
    this.roster.clear();
    this.clockReady = false;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }

  disconnect() {
    this.connGen++;
    this.stopPingLoop();
    this.stopPosePump();
    this.closePoseMesh();
    this.pendingRtc.length = 0;
    this.pendingPose = null;
    if (this.refundWait) {
      clearTimeout(this.refundWait.timer);
      this.refundWait.resolve(null);
      this.refundWait = null;
    }
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.myId = "";
    this.hostId = "";
    this.trackId = "";
    this.kind = "car";
    this.maxPlayers = 8;
    this.phase = "";
    this.event = null;
    this.myBuyIn = null;
    this.finishSent = false;
    this.pending = null;
    this.spectator = false;
    this.spectateTargetId = "";
    this.roster.clear();
    this.clockReady = false;
    this.clockOffset = 0;
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
  }

  get id() {
    return this.myId;
  }

  get isHost() {
    return !!this.myId && this.myId === this.hostId;
  }

  /** Host-only: begin the race for everyone in the lobby. */
  startRace() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.myId) return;
    // Re-assert room weather so play cannot drift from the create-room choice.
    this.ws.send(JSON.stringify({ t: "start", weather: normalizeWeatherMode(this.weather) }));
  }

  /** Local wall-explode — server freezes this racer on fire (no field reset). */
  reportCrash() {
    if (this.spectator) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.myId) return;
    if (this.phase !== "racing") return;
    this.ws.send(JSON.stringify({ t: "crash" }));
  }

  /** Report a local finish once; the server decides and broadcasts the winner. */
  reportFinish(timeMs: number, bestLapMs: number) {
    if (
      this.spectator ||
      this.finishSent ||
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN ||
      !this.myId ||
      this.phase !== "racing"
    ) {
      return;
    }
    this.finishSent = true;
    this.ws.send(
      JSON.stringify({
        t: "finish",
        timeMs: Math.max(0, Math.round(timeMs)),
        bestLapMs: Number.isFinite(bestLapMs) ? Math.max(0, Math.round(bestLapMs)) : 0,
      }),
    );
  }

  voteForTrack(trackId: string) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.phase !== "finished") return;
    this.ws.send(JSON.stringify({ t: "vote", trackId }));
  }

  /** Event Mode — manual buy-in: submit a pasted cashuA token. */
  submitToken(token: string) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.myId) return;
    const trimmed = token.trim();
    if (!trimmed) return;
    this.ws.send(JSON.stringify({ t: "submitToken", token: trimmed }));
  }

  /** Event Mode Battle — try to collect a money cube (include freshest local pose). */
  pickupCube(cubeId: number, x?: number, z?: number) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.myId) return;
    if (this.phase !== "racing" || !this.event) return;
    const payload: { t: "pickupCube"; cubeId: number; x?: number; z?: number } = {
      t: "pickupCube",
      cubeId: Math.round(cubeId),
    };
    if (Number.isFinite(x) && Number.isFinite(z)) {
      payload.x = +Number(x).toFixed(3);
      payload.z = +Number(z).toFixed(3);
    }
    this.ws.send(JSON.stringify(payload));
  }

  /** Event Mode — winner (Race) or claimable racer (Battle) claims Cashu; tip 0–100 to the dev. */
  claimPot(tipPercent: number) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.myId) return;
    if (this.phase !== "finished" || !this.event) return;
    this.ws.send(
      JSON.stringify({
        t: "claimPot",
        tipPercent: Math.max(0, Math.min(100, Math.round(tipPercent))),
      }),
    );
  }

  /**
   * Ask the server to leave (and refund a paid lobby buy-in). Resolves with the
   * refund payload when one arrives, or null on timeout / unpaid leave.
   */
  leaveRoom(timeoutMs = 4_000): Promise<{
    ok: boolean;
    token?: string;
    sats?: number;
    mock?: boolean;
    error?: string;
  } | null> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.myId) {
      return Promise.resolve(null);
    }
    if (this.refundWait) {
      clearTimeout(this.refundWait.timer);
      this.refundWait.resolve(null);
      this.refundWait = null;
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.refundWait?.resolve === resolve) this.refundWait = null;
        resolve(null);
      }, Math.max(500, timeoutMs));
      this.refundWait = { resolve, timer };
      try {
        this.ws!.send(JSON.stringify({ t: "leave" }));
      } catch {
        clearTimeout(timer);
        this.refundWait = null;
        resolve(null);
      }
    });
  }

  /** Queue pose from the render loop; a 30Hz pump keeps uplink steady on hitchy FPS. */
  maybeSendPose(
    _dt: number,
    pose: {
      x: number;
      z: number;
      h: number;
      s: number;
      g: string;
      lap: number;
    },
  ) {
    if (this.spectator) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.myId) return;
    if (this.phase !== "racing" && this.phase !== "finished") return;
    this.pendingPose = pose;
    this.ensurePosePump();
    this.flushPendingPose();
  }

  private ensurePosePump() {
    if (this.posePumpTimer != null) return;
    const gen = this.connGen;
    this.posePumpTimer = setInterval(() => {
      if (gen !== this.connGen || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.stopPosePump();
        return;
      }
      if (this.phase !== "racing" && this.phase !== "finished") return;
      this.flushPendingPose();
    }, NET_TICK_MS);
  }

  private stopPosePump() {
    if (this.posePumpTimer != null) {
      clearInterval(this.posePumpTimer);
      this.posePumpTimer = null;
    }
  }

  private flushPendingPose() {
    const pose = this.pendingPose;
    if (!pose || !this.ws || this.ws.readyState !== WebSocket.OPEN || !this.myId) return;
    const now = performance.now();
    if (now - this.lastPoseAt < NET_TICK_MS * 0.9) return;
    this.lastPoseAt = now;
    this.poseMesh?.sendPose({
      id: this.myId,
      x: pose.x,
      z: pose.z,
      h: pose.h,
      s: pose.s,
      g: pose.g,
      lap: pose.lap,
    });
    this.ws.send(
      JSON.stringify({
        t: "pose",
        x: +pose.x.toFixed(3),
        z: +pose.z.toFixed(3),
        h: +pose.h.toFixed(4),
        s: +pose.s.toFixed(3),
        g: pose.g,
        lap: pose.lap,
      }),
    );
  }

  ping() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const n = performance.now();
    this.pingAt = n;
    this.ws.send(JSON.stringify({ t: "ping", n }));
  }

  /** 2s ping loop for the lifetime of a socket — self-stops when it goes stale. */
  private startPingLoop(ws: WebSocket, gen: number) {
    this.stopPingLoop();
    this.pingTimer = setInterval(() => {
      if (gen !== this.connGen || this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        this.stopPingLoop();
        return;
      }
      this.ping();
    }, 2000);
  }

  private stopPingLoop() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}
