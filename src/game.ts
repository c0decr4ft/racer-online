import * as THREE from "three";
import {
  createVehicle,
  CAR_PALETTE,
  disposeVehicleGroup,
  enableHeadlightCameras,
  setVehicleHeadlights,
  stripVehicleSpotLights,
} from "./car";
import {
  createTrack,
  disposeTrack,
  LapGateProgress,
  projectOnTrack,
  projectOnTrackNear,
  TRACKS,
  randomTrackId,
  DEFAULT_TRACK_ID,
  getTrackDef,
  DRIFT_TRACK_ID,
  isDriftTrack,
} from "./track";
import { drawTrackPreview } from "./mapPreview";
import { Input, type InputState } from "./input";
import { PadHost } from "./pad/host";
import { handlePadMenu } from "./pad/menu";
import { isTouchPrimary, TouchControls, viewportSize } from "./touch";
import { Vehicle, RivalAI } from "./vehicle";
import { NetClient, RemotePlayer, type WelcomeInfo } from "./net/client";
import { closeControlsHelp, closeHomeInstructions } from "./controlsHelp";
import { closeSocialHub } from "./social/ui";
import { WreckFire } from "./wreckFire";
import type { EventGameMode, EventRoomInfo, NetVehicleKind, PlayerPose, BattleCubeWire } from "./net/protocol";
import {
  animateBattleCubes,
  BATTLE_PICKUP_CLIENT_PAD,
  BATTLE_PICKUP_RADIUS,
  BATTLE_TRACK_WIDTH_SCALE,
  disposeBattleCubes,
  distSqPointToSegmentXZ,
  spawnBattleCubeMeshes,
  type BattleCubeVisual,
} from "./battleCubes";
import {
  boardSourceLabel,
  fetchLeaderboard,
  formatBoardTime,
  getLocalDriverName,
  sanitizeDriverName,
  saveLocalDriverName,
  submitScore,
  wouldQualify,
  type LeaderboardEntry,
} from "./net/leaderboard";
import { getSession, onSessionChange } from "./nostr/session";
import { ensureNostrLogin, getCurrentProfile } from "./nostr/ui";
import { fetchProfile, shortNpub } from "./nostr/profile";
import { listFriends } from "./social/friends";
import { sendGameInvites } from "./social/organize";
import { refreshFriendDisplayNames } from "./social/ui";
import {
  fetchDevPubkey,
  fetchDevTips,
  markTipsClaimed,
  retryDevTip,
  withdrawDevTips,
  fetchDevFeedback,
  markDevFeedbackRead,
  deleteDevFeedback,
  signDevAuth,
  type DevTipsSummary,
  type DevWalletAudit,
  type DevEventRow,
  type DevActivityEntry,
  type DevFeedbackMessage,
} from "./net/devTips";
import {
  fetchPresence,
  type PresenceSnapshot,
} from "./net/presence";

/** QRCode is only needed for payment/login QRs — lazy-load it off the hot path. */
const qrCode = () => import("qrcode");
import { GameAudio } from "./audio";
import { setFeedbackBtnVisible } from "./feedbackCompose";
import {
  GARAGE_SWATCHES,
  hexColor,
  isDevGarageKind,
  loadGarage,
  parseHexColor,
  saveGarage,
  type GarageLoadout,
  type VehicleKind,
} from "./garage";
import { setVersionSwitcherVisible } from "./versions";
import {
  applyWireWeather,
  normalizeWeatherMode,
  pickWeather,
  WeatherController,
  type WeatherMode,
} from "./weather";
import { hashAnimalSeed, WildlifeHerd } from "./wildlife";
import {
  bindWebglContextRecovery,
  createGameRenderer,
  isSoftwareLikeGpu,
  settingsForTier,
  type PerfSettings,
  type PerfTier,
} from "./perfQuality";
import {
  effectsFlashIntensity,
  effectsParticleCount,
  graphicsToTier,
  loadSettings,
  soundGain,
  type GameSettings,
  type QualityLevel,
} from "./settings";
import {
  clearAllGhostRecordings,
  GhostPlayer,
  GhostRecorder,
  loadGhostRecording,
  maybeSaveBestGhost,
  toGhostKind,
} from "./ghost";

function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "--:--.---";
  const total = Math.floor(ms);
  if (total === _fmtTimeMs) return _fmtTimeStr;
  _fmtTimeMs = total;
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const milli = total % 1000;
  _fmtTimeStr = `${m}:${s.toString().padStart(2, "0")}.${milli.toString().padStart(3, "0")}`;
  return _fmtTimeStr;
}

let _fmtTimeMs = -1;
let _fmtTimeStr = "--:--.---";

const TOTAL_LAPS = 3;
const COUNTDOWN_STEPS = ["3", "2", "1", "GO"] as const;
/** Thinner Forest Loop backdrop behind the home menu (race rebuilds at full density). */
const MENU_SCENERY_SCALE = 0.4;
const COUNTDOWN_STEP_MS = 1000;
/** Distinct wall hits before the player car explodes and the race restarts. */
const WALL_HIT_LIMIT = 10;
/** Engine starts smoking on this hit — explode still fires at WALL_HIT_LIMIT. */
const ENGINE_SMOKE_HITS = 9;
/** Concurrent puffs at hit 9 — dense enough to read at speed. */
const ENGINE_SMOKE_COUNT = 180;
/** Min seconds between counted wall hits (sliding shouldn't rack them up). */
const WALL_HIT_COOLDOWN = 0.4;
/** Brief DESTROYED hold before auto-restart. */
const EXPLODE_RESTART_MS = 1600;
/** Sector splits — track-t fractions where a sector boundary is crossed (S1/S2 end). */
const SECTOR_T = [1 / 3, 2 / 3];
/** localStorage prefix for best-ever sector times per course/kind. */
const SECTOR_STORAGE_PREFIX = "racer.sectors.";
/** Launch ramp — off-the-line power starts low and ramps like short-shifting. */
const LAUNCH_MIN_POWER = 0.42;
const LAUNCH_RAMP_S = 3.6;
/** Dev-only GOD MODE: AI power multiplier (a lot faster, that is the point). */
const GOD_MODE_AI_POWER = 1.5;
/** Dev-only GOD MODE on City Circuit (`oval-circuit`): shared player+AI speed/accel scale. */
const CITY_TRACK_ID = "oval-circuit";
const GOD_MODE_CITY_SPEED = 1.3;

/**
 * Skill tiers + fixed racing-line offsets (same every race). Player is slot 0.
 * Each AI owns one offset forever: centerline + lateralNormal * offset.
 * Road half≈7, walls≈6.45, car≈1.0 wide → |offset| ≤ 2.8 keeps grooves
 * clear of barriers. Each rival re-traces center+normal*offset densely.
 *
 * Path t is race direction; SF checkers sit at t=0. Negative t (wrapped) keeps
 * every nose behind the line — player rearmost, pace setter closest to SF.
 * Skill + mild powerMul → cruise ~200–250 (fast but playable pack).
 */
const GRID = [
  { offset: -2.55, t: -0.048, skill: 1.0 }, // player — rearmost
  { offset: 2.35, t: -0.038, skill: 1.55 }, // back
  { offset: -1.15, t: -0.030, skill: 1.72 }, // back
  { offset: 0.85, t: -0.022, skill: 1.92 }, // mid
  { offset: -2.75, t: -0.014, skill: 2.12 }, // front
  { offset: 2.6, t: -0.006, skill: 2.35 }, // front — pace setter, still behind SF
];

/** Multiplayer grid uses up to three evenly spaced cars per row (3 in front, 3 in back). */
const ONLINE_GRID_HALF_WIDTH = 3.4;
const ONLINE_GRID_MAX_COLUMNS = 3;
/** Track-t of the front row — behind start/finish, facing race direction. */
const ONLINE_START_T = -0.016;
const ONLINE_ROW_GAP_T = 0.011;
/** Solo Race — alone at the front of the line. */
const SOLO_START_T = -0.006;
const SOLO_START_OFFSET = 0;
/** Test Drive — alone at the end (rearmost) of the start line. */
const PRACTICE_START_T = GRID[0]!.t;
const PRACTICE_START_OFFSET = 0;
/**
 * Last Event Mode Cashu payout token. Claimed pots are not re-sent by the
 * server — if the finish overlay is hidden before COPY, this is the backup.
 */
const EVENT_PAYOUT_STORAGE_KEY = "racer-last-event-payout-v1";

export class Game {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera: THREE.PerspectiveCamera;
  /** Roof-mounted look-behind cam for the always-on rearview inset. */
  private rearCamera: THREE.PerspectiveCamera;
  input = new Input();
  /** Phone linked from the QR button. Replaces gamepad input. */
  readonly phonePad = new PadHost({
    onDrive: (drive) => {
      this.input.setPhoneDrive(drive);
      if (drive.shift) this.input.requestShift(drive.shift);
      if (drive.pause) this.input.requestPause();
    },
    onMenu: (key) => handlePadMenu(key),
    onStatus: (text) => this.showToast(text),
  });
  private touch = new TouchControls(this.input);
  private touchMode = false;
  track = createTrack(DEFAULT_TRACK_ID, { sceneryScale: MENU_SCENERY_SCALE });
  /** Active course id — rebuilt when starting a mode or Race Again (random). */
  private trackId = DEFAULT_TRACK_ID;
  /** True while the active mesh is the reduced-density home backdrop. */
  private menuScenery = true;
  /** Board panel currently showing this course. */
  private boardTrackId = DEFAULT_TRACK_ID;
  player!: Vehicle;
  rivals: RivalAI[] = [];
  private audio = new GameAudio();
  /** Show picture-in-picture rearview while driving (hidden on pause/home/finish). */
  private wantRearview = false;
  /** One-shot shadow rebuild after home/track transitions (menu orbit is static-lit). */
  private shadowNeedsWarmup = true;
  /** Cadence counter — rebuild soft shadows every N live frames (GPU hitch cut). */
  private shadowFrame = 0;
  /** Frame-time EMA (ms) — kept for diagnostics; quality is Settings-only. */
  private fpsEmaMs = 16.7;
  /** Sustained slow frames → skip minimap / rain particles (never skip shadow maps). */
  private perfThrottle = false;
  /** Manual Settings → Graphics (never auto-detected). */
  private qualityTier: PerfTier = "high";
  private perf: PerfSettings = settingsForTier("high");
  /** Manual Settings → Effects (explosions / smoke). */
  private effectsLevel: QualityLevel = "high";
  /** Manual Settings → Ghost mode (best full-race replay). */
  private ghostEnabled = true;
  private ghostPlayer: GhostPlayer | null = null;
  private readonly ghostRecorder = new GhostRecorder();
  private sunLight: THREE.DirectionalLight | null = null;
  /** Reused coasting input when finished/wrecked online — avoid per-frame object alloc. */
  private readonly _coastInput: InputState = {
    throttle: 0,
    brake: 0,
    handbrake: 0,
    steer: 0,
    gear: null,
    shiftDelta: 0,
    reset: false,
    pause: false,
    fire: false,
    jump: false,
    descend: false,
    lookDown: false,
  };
  private readonly _pathScratch = new THREE.Vector3();

  running = false;
  finished = false;
  paused = false;
  /** Infinite practice — same track/AI, no race finish. */
  practice = false;
  /** Timed race with no AI rivals — empty track, wall explode on. */
  solo = false;
  online = false;
  /** Event Mode lobby flow (Lightning buy-in gate + winner's pot) vs plain multiplayer. */
  private eventMode = false;
  /** Host-chosen room flavor — Race (default) or Battle (Event only). */
  private eventGameMode: EventGameMode = "race";
  /** Battle item boxes currently in the scene. */
  private battleCubes: BattleCubeVisual[] = [];
  /**
   * Pending pickup attempts — cubeId → last send time (ms).
   * Cleared on server `cubeTaken`. Retries if the server rejected (stale pose)
   * so driving through a box doesn't permanently miss.
   */
  private battlePickupPending = new Map<number, number>();
  /** Previous player XZ for segment sweep (tunneling between frames). */
  private battlePrevX = 0;
  private battlePrevZ = 0;
  private battlePrevValid = false;
  /** Width scale used for the active track mesh (1 = normal; battle uses BATTLE_TRACK_WIDTH_SCALE). */
  private trackWidthScale = 1;
  /**
   * Top-left Mario Kart–style roulette: cycles decoy sat amounts, then locks the
   * cube’s real share (pot-accounting is server-side — display only).
   */
  private battleRoulette: {
    award: number;
    earningsAfter: number;
    options: number[];
    startMs: number;
    lockAtMs: number;
    locked: boolean;
  } | null = null;
  private remotes = new Map<string, RemotePlayer>();
  private readonly seenRemoteIds = new Set<string>();
  private net: NetClient;
  private pingTimer = 0;
  private labelRoot = document.getElementById("player-tags")!;
  /** Player garage loadout — bots match `kind` (dev extras race cars). */
  private garage: GarageLoadout = loadGarage();
  /** Waiting in multiplayer lobby (connected, race not started). */
  private inLobby = false;
  /** True after create/join until welcome, leave, or cancel — blocks late welcomes. */
  private expectingLobby = false;
  /** Waiting for DEV spectate welcome after clicking a live-feed name. */
  private expectingSpectate = false;
  /** Attached as DEV spectator — chase-cam only, no local car. */
  private roomSpectating = false;
  /** Preferred chase target from the live feed click. */
  private preferredSpectateTargetId: string | null = null;
  private lobbyPlayers: PlayerPose[] = [];
  private mpCreateTrackId = DEFAULT_TRACK_ID;
  /** Rooms are car/bike only — dev garage extras never leave the local garage. */
  private mpCreateKind: NetVehicleKind = "car";
  private mpCreateWeather: WeatherMode = "dry";
  /** Create-room: which friends are ticked for lobby invites (explicit only). */
  private mpInviteSelected = new Set<string>();
  /** Create-room / lobby: show weather on the menu track before the race starts. */
  private mpWeatherPreview = false;
  /** Event Mode buy-in: which QR is showing (Cashu creqA vs Lightning bolt11). */
  private buyInPayMethod: "cashu" | "lightning" = "cashu";
  private buyInInvoice: {
    paymentRequest: string;
    bolt11: string;
    amountSats: number;
    mock: boolean;
    buyInSats?: number;
    feeSats?: number;
  } | null = null;
  /** Dev dashboard: server-configured dev pubkey (null = not configured / unknown yet). */
  private devPubkey: string | null = null;
  private devPubkeyFetched = false;
  /** Feedback inbox: reveal dismissed (read) messages when true. */
  private devShowReadFeedback = false;
  /** Live player feed poll while the DEV dashboard is open. */
  private devLivePollTimer: ReturnType<typeof setInterval> | null = null;
  private devLivePollInFlight = false;

  private lap = 1;
  private lastT = 0;
  private crossedOnce = false;
  /** Mid-lap progress gates — SF wrap only scores when these are complete. */
  private gates = new LapGateProgress();
  private raceStart = 0;
  private lapStart = 0;
  private bestLap = Infinity;
  /** Sector splits — index of the next boundary (0..SECTOR_T.length). */
  private sectorIdx = 0;
  private sectorStartMs = 0;
  /** Best-ever sector times for the active course/kind (loaded from storage). */
  private sectorRef: number[] | null = null;
  private pauseTotal = 0;
  private pauseBegan = 0;
  private lastFrame = performance.now();
  private lastHudAt = 0;
  private camPos = new THREE.Vector3();
  private camLook = new THREE.Vector3();
  /** Last known track-t per vehicle/remote — keeps projection sticky so it
   *  never snaps to a different section of the circuit that passes nearby. */
  private stickyT = new WeakMap<object, number>();

  private el = {
    speed: document.getElementById("speed")!,
    gear: document.getElementById("gear")!,
    speedDial: document.getElementById("speed-dial"),
    tachFill: document.getElementById("tach-fill"),
    tachNeedle: document.getElementById("tach-needle"),
    lap: document.getElementById("lap")!,
    time: document.getElementById("time")!,
    best: document.getElementById("best")!,
    overlay: document.getElementById("overlay")!,
    finish: document.getElementById("finish")!,
    pause: document.getElementById("pause")!,
    pauseBtn: document.getElementById("pause-btn")!,
    finalTime: document.getElementById("final-time")!,
    finalBest: document.getElementById("final-best")!,
    finishEyebrow: document.getElementById("finish-eyebrow")!,
    finishTitle: document.getElementById("finish-title")!,
    finalPlace: document.getElementById("final-place")!,
    mpMapVote: document.getElementById("mp-map-vote")!,
    mpMapVoteGrid: document.getElementById("mp-map-vote-grid")!,
    mpMapVoteStatus: document.getElementById("mp-map-vote-status")!,
    restartBtn: document.getElementById("restart-btn") as HTMLButtonElement,
    position: document.getElementById("position"),
    netStatus: document.getElementById("net-status")!,
    wrongWay: document.getElementById("wrong-way")!,
    delta: document.getElementById("delta")!,
    leaderboard: document.getElementById("leaderboard")!,
    boardList: document.getElementById("board-list")!,
    boardSource: document.getElementById("board-source")!,
    nameEntry: document.getElementById("name-entry")!,
    driverName: document.getElementById("driver-name") as HTMLInputElement,
    countdown: document.getElementById("countdown")!,
    rearview: document.getElementById("rearview-frame")!,
    minimap: document.getElementById("minimap") as HTMLCanvasElement,
    wallHits: document.getElementById("wall-hits")!,
    explodeFlash: document.getElementById("explode-flash")!,
    spectateHud: document.getElementById("spectate-hud")!,
    spectateTitle: document.getElementById("spectate-title")!,
    spectateHint: document.getElementById("spectate-hint")!,
    spectateNextBtn: document.getElementById("spectate-next-btn") as HTMLButtonElement,
    animalHit: document.getElementById("animal-hit")!,
    mapSelect: document.getElementById("map-select")!,
    mapGrid: document.getElementById("map-grid")!,
    mapSelectTitle: document.getElementById("map-select-title")!,
    mapSelectTagline: document.getElementById("map-select-tagline")!,
    boardTrackGrid: document.getElementById("board-track-grid")!,
    garage: document.getElementById("garage")!,
    multiplayer: document.getElementById("multiplayer")!,
    garagePrimary: document.getElementById("garage-primary") as HTMLInputElement,
    garageAccent: document.getElementById("garage-accent") as HTMLInputElement,
    mpEntry: document.getElementById("mp-entry")!,
    mpCreate: document.getElementById("mp-create")!,
    mpJoin: document.getElementById("mp-join")!,
    mpLobby: document.getElementById("mp-lobby")!,
    mpCreateName: document.getElementById("mp-create-name") as HTMLInputElement,
    mpCreateRoom: document.getElementById("mp-create-room") as HTMLInputElement,
    mpCreatePass: document.getElementById("mp-create-pass") as HTMLInputElement,
    mpCreateMax: document.getElementById("mp-create-max") as HTMLInputElement,
    mpCreateStatus: document.getElementById("mp-create-status")!,
    mpCreateTrackGrid: document.getElementById("mp-create-track-grid")!,
    mpJoinName: document.getElementById("mp-join-name") as HTMLInputElement,
    mpJoinRoom: document.getElementById("mp-join-room") as HTMLInputElement,
    mpJoinPass: document.getElementById("mp-join-pass") as HTMLInputElement,
    mpJoinStatus: document.getElementById("mp-join-status")!,
    mpLobbyTitle: document.getElementById("mp-lobby-title")!,
    mpLobbyMeta: document.getElementById("mp-lobby-meta")!,
    mpLobbyPlayers: document.getElementById("mp-lobby-players")!,
    mpLobbyFeed: document.getElementById("mp-lobby-feed")!,
    mpStatus: document.getElementById("mp-status")!,
    mpStartBtn: document.getElementById("mp-start-btn") as HTMLButtonElement,
  };

  private weather!: WeatherController;
  private pendingFinishMs = 0;
  private mapVoteOptions: string[] = [];
  private mapVoteTrackId = "";
  private mapVoteEndsAt = 0;
  private mapVoteReceived = 0;
  private mapVoteTotal = 0;
  private mapVoteTimer = 0;
  private scoreSaveInFlight = false;
  /** Animal-hit name banner (e.g. "COW!") — hide after fade. */
  private animalHitUntil = 0;
  /** Ignore stale async board fetches when switching maps quickly. */
  private boardLoadGen = 0;

  /** Player wall-hit explode — counted distinct contacts only. */
  private wallHits = 0;
  private wallTouching = false;
  private wallHitCooldown = 0;
  /** Wall damage: which CAR side the last wall hit was on (+1 right / -1 left). */
  private lastWallSideCar = 1;
  /** Accumulated scuff meshes — removed again in restoreBodywork. */
  private damageScuffs: THREE.Mesh[] = [];
  /** Named panels skewed loose — stored with their pristine rotations. */
  private damagePanels: { mesh: THREE.Mesh; rx: number; rz: number }[] = [];
  /** Cracked glass material snapshot (restored on bodywork restore). */
  private damageGlass: { mat: THREE.MeshStandardMaterial; color: number; rough: number } | null = null;
  /** Body paint emissive before the first hit (restored on bodywork restore). */
  private damageBodyEmissive: { mat: THREE.MeshStandardMaterial; emission: number } | null = null;
  /** Soft puffs leaking from the engine at ENGINE_SMOKE_HITS. */
  private engineSmoke: THREE.Points | null = null;
  private engineSmokeLife: Float32Array | null = null;
  private engineSmokeVel: Float32Array | null = null;
  private engineSmokeTex: THREE.CanvasTexture | null = null;
  private readonly _smokeWorld = new THREE.Vector3();
  private readonly _scuffGeo = new THREE.BoxGeometry(0.02, 0.18, 0.34);
  private readonly _scuffMat = new THREE.MeshStandardMaterial({
    color: 0x0a0c10,
    roughness: 0.95,
    metalness: 0.05,
  });
  private exploding = false;
  /** Multiplayer/event: crashed racer burns in place and cannot drive. */
  private onlineWrecked = false;
  private localWreckFire: WreckFire | null = null;
  private wreckBannerUntil = 0;
  /** Seconds the local car has been overlapping a burning wreck (MP fire spread). */
  private wreckContactS = 0;
  private readonly wreckedIds = new Set<string>();
  private lastFieldResetAt = 0;
  /**
   * Multiplayer spectator: chase-cam another living remote after finish/wreck,
   * or DEV live-feed watch of an entire room.
   */
  private spectating = false;
  private spectateTargetId: string | null = null;
  private spectateJumpHeld = false;
  /** Local finish reported online — waiting for raceResult before finish overlay. */
  private onlineFinishPending = false;
  /** Dev dashboard GOD MODE — AI power (+ city speed); local only, never syncs. */
  private godMode = false;
  private explodeRestartAt = 0;
  private explodeParts: {
    mesh: THREE.Mesh;
    vel: THREE.Vector3;
    life: number;
  }[] = [];
  private explodeFlashLight: THREE.PointLight | null = null;

  /** Per-track wildlife herd — null only if a track has no animal spec. */
  private wildlife: WildlifeHerd | null = null;
  /** Shared online herd seed — same value on every client in the room. */
  private onlineAnimalSeed = 1;
  /** Scratch pack for wildlife hits (avoid clobbering `_pack` mid-frame). */
  private readonly _wildlifePack: Vehicle[] = [];

  /** Cached centerline samples for the 2D minimap (rebuilt if path changes). */
  private minimapPath: THREE.CatmullRomCurve3 | null = null;
  private minimapPts: { x: number; z: number }[] = [];
  private minimapBounds = { cx: 0, cz: 0, span: 1 };
  private minimapCtx: CanvasRenderingContext2D | null = null;
  /** Baked track outline — redrawn only when canvas size/path changes. */
  private minimapTrackCanvas: HTMLCanvasElement | null = null;
  private minimapTrackKey = "";
  /** Avoid rewriting rearview frame CSS every frame when layout is unchanged. */
  private rearLayoutKey = "";

  /** Grid hold: -1 idle, 0..3 = 3/2/1/GO. Cars frozen until GO releases. */
  private countdownIndex = -1;
  private countdownStepAt = 0;

  private readonly _camIdeal = new THREE.Vector3();
  private readonly _camLookTarget = new THREE.Vector3();
  private readonly _wallN = new THREE.Vector3();
  private readonly _lapTangent = new THREE.Vector3();
  private readonly _explodeGeo = new THREE.BoxGeometry(0.28, 0.28, 0.28);
  /** Reused pack list for AI update + local collisions (no per-frame alloc). */
  private readonly _pack: Vehicle[] = [];
  /** Scratch list for night emissive lamps on AI/remotes (no SpotLights). */
  private readonly _lampMeshes: THREE.Group[] = [];
  /** Cached rival minimap CSS colors — avoid hex string alloc every HUD frame. */
  private readonly _rivalCss = CAR_PALETTE.rivals.map(
    (c) => `#${c.toString(16).padStart(6, "0")}`,
  );
  private _rearAspect = 0;
  private viewport = viewportSize();

  constructor(canvas: HTMLCanvasElement) {
    const saved = loadSettings();
    this.qualityTier = graphicsToTier(saved.graphics);
    this.effectsLevel = saved.effects;
    this.ghostEnabled = saved.ghost;
    // Software / virtual GPUs only. A laptop with a real GPU keeps the saved tier.
    if (isSoftwareLikeGpu()) this.qualityTier = "low";
    this.perf = settingsForTier(this.qualityTier);
    this.perfThrottle = this.qualityTier !== "high";
    this.audio.setMasterVolume(soundGain(saved.sound));

    // Cap DPR for stable FPS on retina / weak GPUs. Prefer high-performance GL,
    // then fall back so dual-GPU laptops / flaky drivers don't leave a blue clear.
    this.renderer = createGameRenderer({
      canvas,
      antialias: this.perf.antialias,
    });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, this.perf.maxPixelRatio));
    const boot = this.viewport;
    this.renderer.setSize(boot.w, boot.h);
    this.renderer.setClearColor(0x87a0bc, 1);
    this.renderer.shadowMap.enabled = this.perf.shadows;
    // Soft PCF — blurred contact shadows instead of blocky texel cubes.
    this.renderer.shadowMap.type = this.perf.softShadows
      ? THREE.PCFSoftShadowMap
      : THREE.BasicShadowMap;
    // Rebuild once per frame before the main pass so the rearview inset does
    // not re-render the shadow map.
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.2;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    bindWebglContextRecovery(
      canvas,
      () => {
        this.showToast("Graphics hiccup — recovering…");
      },
      () => {
        this.shadowNeedsWarmup = true;
        this.applyPerfSettings(this.qualityTier, { force: true });
        this.showToast("Graphics restored");
      },
    );

    this.camera = new THREE.PerspectiveCamera(55, boot.w / boot.h, 0.1, this.perf.cameraFar);
    this.rearCamera = new THREE.PerspectiveCamera(70, 1.6, 0.2, Math.min(400, this.perf.cameraFar));
    // SpotLights share HEADLIGHT_LAYER; cameras must include it to collect them.
    enableHeadlightCameras(this.camera, this.rearCamera);
    this.scene.background = new THREE.Color(0x87a0bc);
    this.scene.fog = new THREE.Fog(0x87a0bc, 160, Math.min(520, this.perf.cameraFar + 40));

    // Resident flash light — never add/remove (shader recompile freezes on weak GPUs).
    this.explodeFlashLight = new THREE.PointLight(0xff7a3a, 0, 28);
    // Always in the light list. Hiding it on explode-end changes NUM_POINT_LIGHTS
    // and recompiles every material mid-race.
    this.explodeFlashLight.visible = true;
    this.explodeFlashLight.intensity = 0;
    this.scene.add(this.explodeFlashLight);

    this.net = new NetClient({
      onWelcome: (info) => this.onNetWelcome(info),
      onJoin: (p) => {
        if (this.inLobby || (this.roomSpectating && !this.running)) {
          this.upsertLobbyPlayer(p);
          if (this.inLobby) this.renderLobby();
        } else if (this.running) {
          this.spawnRemote(p);
          if (this.online && !this.roomSpectating) this.showToast(`${p.name} joined the race`);
          if (this.roomSpectating && this.spectating) this.refreshSpectateHud();
        }
      },
      onLeave: (id, hostId) => {
        if (this.inLobby || (this.roomSpectating && !this.running)) {
          this.lobbyPlayers = this.lobbyPlayers.filter((p) => p.id !== id);
          if (hostId) this.net.hostId = hostId;
          if (this.inLobby) this.renderLobby();
        } else {
          // Mid-race / vote screen — tell everyone else who dropped.
          const name = this.remotes.get(id)?.name;
          this.removeRemote(id);
          if (name && this.online && !this.roomSpectating) this.showToast(`${name} left the room`);
          if (this.roomSpectating && this.spectating && this.spectateTargetId === id) {
            if (!this.cycleSpectateTarget(1)) this.exitSpectate();
          }
        }
      },
      onClosed: (reason) => {
        const racing = this.running;
        this.showToast(reason);
        if (racing) this.goHome();
        else this.closeMultiplayer();
      },
      onNotice: (text) => {
        this.pushLobbyNotice(text);
        if (this.inLobby) {
          this.el.mpStatus.textContent = text;
          const inv = document.getElementById("mp-invoice-status");
          if (inv && /buy-in request|token rejected/i.test(text)) inv.textContent = text;
        }
      },
      onLobby: (info) => {
        if (!this.inLobby) return;
        this.lobbyPlayers = info.players;
        this.net.hostId = info.hostId;
        this.net.trackId = info.trackId;
        this.net.kind = info.kind === "bike" ? "bike" : "car";
        this.net.weather = normalizeWeatherMode(info.weather);
        this.net.maxPlayers = info.maxPlayers;
        this.applyMenuWeatherPreview(this.net.weather);
        this.renderLobby();
      },
      onStart: (at, trackId, kind, weather, battleCubes) => {
        this.onlineAnimalSeed = hashAnimalSeed(`${trackId}:${Math.round(at)}`);
        this.beginOnlineRace(trackId, kind, weather, battleCubes);
      },
      onCubeTaken: (info) => this.onBattleCubeTaken(info),
      onCubesDropped: (info) => this.onBattleCubesDropped(info),
      onWrecked: (id, name) => this.applyOnlineWreck(id, name),
      onFieldReset: () => this.applyOnlineFieldReset(),
      onRaceResult: (winnerId, winnerName, timeMs, trackOptions, voteEndsAt) =>
        this.finishRace({
          winnerId,
          winnerName,
          officialTimeMs: timeMs,
          trackOptions,
          voteEndsAt,
        }),
      onVoteUpdate: (votes, received, total) =>
        this.updateMapVote(votes, received, total),
      onVoteResult: (trackId) => this.showMapVoteResult(trackId),
      onState: (players, at) => this.onNetState(players, at),
      onPeerPose: (player, at) => this.onNetPeerPose(player, at),
      onEventInvoice: (creq, amountSats, mock, buyInSats, feeSats, bolt11) =>
        this.showBuyInInvoice(creq, amountSats, mock, buyInSats, feeSats, bolt11),
      onPayoutResult: (result) => this.onPayoutResult(result),
      onBuyInRefund: (result) => this.onBuyInRefund(result),
      onEventUpdate: (event) => {
        if (!event) return;
        // Fee / claimable patch after finish — refresh checkout numbers if visible.
        if (document.getElementById("event-checkout") && !document.getElementById("event-checkout")?.classList.contains("hidden")) {
          this.updateEventTipBreakdown();
        }
      },
      onError: (message) => {
        if (this.expectingLobby && !this.inLobby) this.expectingLobby = false;
        if (this.expectingSpectate) {
          this.expectingSpectate = false;
          this.preferredSpectateTargetId = null;
          const live = document.getElementById("dev-live-status");
          if (live) live.textContent = `Watch failed — ${message}`;
          document.getElementById("dev-dash")?.classList.remove("hidden");
          this.startDevLiveFeed();
        }
        this.setNetStatus(message, "bad");
        this.setMpFormStatus(message);
        this.el.mpStatus.textContent = message;
        if (!this.running && !this.inLobby && !this.el.multiplayer.classList.contains("hidden")) {
          this.online = false;
        }
      },
      onStatus: (text) => {
        if (
          this.expectingLobby &&
          !this.inLobby &&
          /fail|Disconnect|error|already|full|wrong|not found/i.test(text)
        ) {
          this.expectingLobby = false;
        }
        if (
          this.expectingSpectate &&
          /fail|Disconnect|error|not found|not the dev|stale auth/i.test(text)
        ) {
          this.expectingSpectate = false;
          this.preferredSpectateTargetId = null;
        }
        const bad = /fail|Disconnect|full|error|wrong|not found|already/i.test(text);
        this.setNetStatus(text, bad ? "bad" : "ok");
        if (!this.running && !this.el.multiplayer.classList.contains("hidden")) {
          this.setMpFormStatus(text);
          if (this.inLobby) this.el.mpStatus.textContent = text;
        }
        // Only leave the lobby on a real drop — ignore stale closes from reconnects.
        if (
          /Disconnect/i.test(text) &&
          this.inLobby &&
          !this.running &&
          !this.net.connected &&
          !this.net.id
        ) {
          this.closeMultiplayer();
        }
        if (
          /Disconnect/i.test(text) &&
          this.roomSpectating &&
          !this.net.connected
        ) {
          this.goHome();
        }
      },
    });

    this.buildWorld();
    this.spawnVehicles();
    this.setAiVisible(false);
    this.snapCamera();
    this.bindUi();
    this.refreshTouchMode();
    void this.refreshDevAccess();

    addEventListener("resize", () => this.onResize());
    addEventListener("orientationchange", () => {
      // Wait a tick for mobile browsers to settle the visual viewport
      setTimeout(() => {
        this.refreshTouchMode();
        this.onResize();
      }, 250);
    });

    // Live connection readout — the NetClient pings every 2s; refresh the status
    // line so lobby and race always show current ping/jitter (never clobber errors).
    setInterval(() => {
      if (!this.net.connected || !this.online) return;
      if (this.el.netStatus.classList.contains("bad")) return;
      if (this.inLobby) this.setNetStatus(`Lobby · ${this.net.room}`, "ok");
      else if (this.running) this.setNetStatus(`Sats Racer · ${this.net.room}`, "ok");
    }, 2000);
    window.visualViewport?.addEventListener("resize", () => this.onResize());
    window.matchMedia("(pointer: coarse)").addEventListener("change", () => this.refreshTouchMode());
    window.matchMedia("(hover: none)").addEventListener("change", () => this.refreshTouchMode());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.input.clearDriveKeys();
      } else if (this.running && !this.paused && !this.finished) {
        void this.audio.unlock();
      }
    });
    this.renderer.setAnimationLoop(() => this.frame());
  }

  /** Detect phone/tablet touchscreens; hide pads on desktop/laptops. */
  private refreshTouchMode() {
    this.touchMode = isTouchPrimary();
    this.touch.syncMode(this.touchMode);
    this.syncTouchControls();
  }

  /** On-screen drive pads only while racing on a touch-primary device. */
  private syncTouchControls() {
    const racing =
      this.touchMode &&
      this.running &&
      !this.paused &&
      !this.finished &&
      !this.exploding &&
      !this.onlineWrecked;
    this.touch.setVisible(racing);
  }

  private bindUi() {
    // Bind menu actions first — syncMuteBtn/onHomeOrBoard must not abort handler wiring
    // if a removed overlay ref throws (that previously left every homepage button dead).
    document.getElementById("start-btn")!.onclick = () => {
      void this.bootFromMenu({ trackId: randomTrackId(this.trackId) });
    };
    document.getElementById("test-drive-btn")!.onclick = () => {
      void this.unlockAndMaybeMenuMusic().then(() => this.openMapSelect());
    };
    document.getElementById("solo-race-btn")!.onclick = () => {
      void this.bootFromMenu({ solo: true, trackId: randomTrackId(this.trackId) });
    };
    document.getElementById("multiplayer-btn")!.onclick = () => {
      void this.unlockAndMaybeMenuMusic()
        .then(() => ensureNostrLogin("Sign in with Nostr to race on Sats Racer"))
        .then((session) => {
          if (session) this.openMultiplayer();
        });
    };
    document.getElementById("event-btn")!.onclick = () => {
      void this.unlockAndMaybeMenuMusic()
        .then(() => ensureNostrLogin("Sign in with Nostr to race event mode"))
        .then((session) => {
          if (session) this.openMultiplayer(true);
        });
    };
    document.getElementById("mp-event-pick-race")!.onclick = () => this.setEventGameModePick("race");
    document.getElementById("mp-event-pick-battle")!.onclick = () => this.setEventGameModePick("battle");
    document.getElementById("map-select-back")!.onclick = () => this.closeMapSelect();
    document.getElementById("test-drift-btn")!.onclick = () => {
      void this.bootFromMenu({ practice: true, solo: true, trackId: DRIFT_TRACK_ID });
    };
    document.getElementById("restart-btn")!.onclick = () => {
      void this.audio.unlock().then(() => {
        this.audio.stopRaceAudio();
        const trackId =
          this.online || this.solo || this.practice
            ? this.trackId
            : randomTrackId(this.trackId);
        this.startRace({
          solo: this.solo,
          practice: this.practice,
          trackId,
        });
      });
    };
    document.getElementById("resume-btn")!.onclick = () => this.resume();
    document.getElementById("pause-restart-btn")!.onclick = () => {
      void this.audio.unlock().then(() => {
        this.audio.stopRaceAudio();
        this.startRace({
          practice: this.practice,
          solo: this.solo,
          trackId: this.trackId,
        });
      });
    };
    document.getElementById("pause-home-btn")!.onclick = () => this.goHome();
    document.getElementById("finish-home-btn")!.onclick = () => this.goHome();
    this.el.pauseBtn.onclick = () => this.pause();
    this.el.spectateNextBtn.onclick = (e) => {
      e.stopPropagation();
      if (this.spectating) this.cycleSpectateTarget(1);
    };

    document.getElementById("home-board-btn")!.onclick = () => {
      void this.unlockAndMaybeMenuMusic().then(() => this.openLeaderboard());
    };
    document.getElementById("dev-btn")!.onclick = () => {
      void this.unlockAndMaybeMenuMusic().then(() => this.openDevDash());
    };
    document.getElementById("dev-close-btn")!.onclick = () => this.closeDevDash();
    document.getElementById("dev-claim-all")!.onclick = () => void this.claimDevTip();
    document.getElementById("dev-withdraw-btn")!.onclick = () => void this.withdrawDevWallet();
    document.getElementById("dev-withdraw-copy")!.onclick = () => this.copyDevWithdrawToken();
    document.getElementById("dev-orphan-copy")!.onclick = () => this.copyDevOrphanToken();
    document.getElementById("dev-god-btn")!.onclick = () => this.toggleGodMode();
    document.getElementById("home-garage-btn")!.onclick = () => {
      void this.unlockAndMaybeMenuMusic().then(() => this.openGarage());
    };
    document.getElementById("board-close-btn")!.onclick = () => {
      this.el.leaderboard.classList.add("hidden");
      this.audio.playMenuMusic();
    };
    document.getElementById("garage-back-btn")!.onclick = () => this.closeGarage(false);
    document.getElementById("garage-save-btn")!.onclick = () => this.closeGarage(true);
    document.getElementById("garage-kind-car")!.onclick = () => this.setGarageKind("car");
    document.getElementById("garage-kind-bike")!.onclick = () => this.setGarageKind("bike");
    document.getElementById("garage-kind-bird")!.onclick = () => this.setGarageKind("bird");
    this.el.garagePrimary.addEventListener("input", () => {
      this.setGarageChannel("primary", parseHexColor(this.el.garagePrimary.value, this.garage.primary));
    });
    this.el.garageAccent.addEventListener("input", () => {
      this.setGarageChannel("accent", parseHexColor(this.el.garageAccent.value, this.garage.accent));
    });
    this.bindGarageColorPickers();

    document.getElementById("mp-back-btn")!.onclick = () => this.closeMultiplayer();
    document.getElementById("mp-goto-create")!.onclick = () => this.showMpView("create");
    document.getElementById("mp-goto-join")!.onclick = () => this.showMpView("join");
    document.getElementById("mp-create-back")!.onclick = () => this.cancelMpConnect("entry");
    document.getElementById("mp-join-back")!.onclick = () => this.cancelMpConnect("entry");
    document.getElementById("mp-lobby-leave")!.onclick = () => {
      void this.leaveLobby();
    };
    this.el.mpStartBtn.onclick = () => {
      if (this.net.isHost) this.net.startRace();
    };
    document.getElementById("mp-create-form")!.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.createMultiplayerRoom();
    });
    document.getElementById("mp-send-friends-toggle")?.addEventListener("click", () => {
      const panel = document.getElementById("mp-send-friends-panel");
      if (!panel) return;
      panel.classList.toggle("hidden");
      const open = !panel.classList.contains("hidden");
      const toggle = document.getElementById("mp-send-friends-toggle");
      if (toggle) {
        const n = this.mpInviteSelected.size;
        toggle.textContent = open
          ? "HIDE FRIENDS"
          : n > 0
            ? `INVITE FRIENDS (${n})`
            : "INVITE FRIENDS";
      }
    });
    document.getElementById("mp-send-friends-list")?.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("button[data-invite-pk]");
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const pk = (btn.dataset.invitePk || "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(pk)) return;
      if (this.mpInviteSelected.has(pk)) this.mpInviteSelected.delete(pk);
      else this.mpInviteSelected.add(pk);
      btn.classList.toggle("is-selected", this.mpInviteSelected.has(pk));
      btn.setAttribute("aria-pressed", this.mpInviteSelected.has(pk) ? "true" : "false");
      this.syncMpInviteToggleLabel();
    });
    document.getElementById("mp-join-form")!.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.joinMultiplayerRoom();
    });
    // Max players: hard-capped at 6 (2 rows of 3 — room to move). Live-clamp
    // manual typing so this can't be bypassed with the keyboard; the server
    // re-clamps anyway.
    this.el.mpCreateMax.max = "6";
    this.el.mpCreateMax.addEventListener("input", () => {
      const v = Number(this.el.mpCreateMax.value);
      if (Number.isFinite(v) && v > 6) this.el.mpCreateMax.value = "6";
    });
    this.el.mpCreateMax.addEventListener("change", () => {
      const v = Number(this.el.mpCreateMax.value);
      if (Number.isFinite(v) && this.el.mpCreateMax.value && v < 2) this.el.mpCreateMax.value = "2";
    });
    document.getElementById("mp-create-kind-car")!.onclick = () => this.setMpCreateKind("car");
    document.getElementById("mp-create-kind-bike")!.onclick = () => this.setMpCreateKind("bike");
    document.getElementById("mp-create-weather-dry")!.onclick = () => this.setMpCreateWeather("dry");
    document.getElementById("mp-create-weather-rain")!.onclick = () => this.setMpCreateWeather("rain");
    document.getElementById("mp-create-weather-night")!.onclick = () => this.setMpCreateWeather("night");
    this.el.overlay.addEventListener("pointerdown", () => {
      void this.unlockAndMaybeMenuMusic();
    });
    this.el.mapSelect.addEventListener("pointerdown", () => {
      void this.unlockAndMaybeMenuMusic();
    });
    document.getElementById("submit-score-btn")!.onclick = () => void this.saveDriverScore();
    // Finish screen, signed out: "Sign in with Nostr to save" → login, then show the save row.
    document.getElementById("nostr-save-login-btn")!.onclick = () => {
      void ensureNostrLogin("Sign in to save your time on the verified board").then((session) => {
        if (session) this.renderNameEntryState();
      });
    };
    // Event Mode: invoice copy, cashu token fallback submit, tip slider, pot claim.
    document.getElementById("mp-invoice-copy")!.onclick = () => this.copyBuyInInvoice();
    document.getElementById("mp-pay-cashu")!.onclick = () => this.setBuyInPayMethod("cashu");
    document.getElementById("mp-pay-ln")!.onclick = () => this.setBuyInPayMethod("lightning");
    document.getElementById("mp-token-submit")!.onclick = () => this.submitBuyInToken();
    document.getElementById("mp-token-input")!.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.submitBuyInToken();
      }
    });
    document.getElementById("event-tip-range")!.oninput = () => this.updateEventTipBreakdown();
    document.getElementById("event-claim-btn")!.onclick = () => this.claimEventPot();
    document.getElementById("event-token-copy")!.onclick = () => {
      const input = document.getElementById("event-payout-token") as HTMLInputElement;
      const btn = document.getElementById("event-token-copy")!;
      const token = String(input.value || "").trim();
      this.persistEventPayoutToken(token);
      void navigator.clipboard
        .writeText(token)
        .then(() => {
          btn.textContent = "COPIED ✓";
          setTimeout(() => (btn.textContent = "COPY TOKEN"), 1500);
        })
        .catch(() => input.select());
    };
    onSessionChange(() => {
      if (!this.el.nameEntry.classList.contains("hidden")) this.renderNameEntryState();
      void this.refreshDevAccess();
    });
    this.el.driverName.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void this.saveDriverScore();
    });
    this.el.driverName.addEventListener("input", () => {
      const cleaned = this.el.driverName.value
        .normalize("NFKC")
        .replace(/[^\p{L}\p{N} _]/gu, "")
        .slice(0, 15);
      if (cleaned !== this.el.driverName.value) this.el.driverName.value = cleaned;
    });
    document.addEventListener("keydown", (e) => {
      if (!this.online || !this.finished || this.el.mpMapVote.classList.contains("hidden")) return;
      const match = /^(?:Digit|Numpad)([1-6])$/.exec(e.code);
      if (!match) return;
      const trackId = this.mapVoteOptions[Number(match[1]) - 1];
      if (!trackId) return;
      e.preventDefault();
      e.stopPropagation();
      this.castMapVote(trackId);
    });

    this.bindMuteBtn();
  }

  private bindMuteBtn() {
    const btn = document.getElementById("mute-btn")!;
    this.syncMuteBtn();
    btn.onclick = () => {
      void this.audio.unlock().then(() => {
        this.audio.toggleUserMute();
        this.syncMuteBtn();
        // If unmuted on home/board, ensure menu track is running
        if (!this.audio.isUserMuted && this.onHomeOrBoard()) {
          this.audio.playMenuMusic();
        }
      });
    };
  }

  /** Speaker icons + visibility: home/board + pause only (hidden while racing). */
  private syncMuteBtn() {
    const btn = document.getElementById("mute-btn")!;
    const muted = this.audio.isUserMuted;
    btn.setAttribute("aria-pressed", muted ? "true" : "false");
    btn.setAttribute("aria-label", muted ? "Unmute sound" : "Mute sound");
    btn.querySelector(".mute-icon-on")!.classList.toggle("hidden", muted);
    btn.querySelector(".mute-icon-off")!.classList.toggle("hidden", !muted);
    // Homepage (incl. BOARD) or pause overlay — not mid-race / countdown / finish
    const onHome = this.onHomeOrBoard();
    btn.classList.toggle("hidden", !(onHome || this.paused));
    // Version: home + finish/results (hidden while racing / countdown / pause)
    // Feedback: homepage/menu only
    setVersionSwitcherVisible(onHome || this.finished);
    setFeedbackBtnVisible(onHome);
  }

  /** Homepage overlay visible (incl. BOARD / garage / multiplayer / friends / map picker). */
  private onHomeOrBoard(): boolean {
    const mapOpen = !this.el.mapSelect.classList.contains("hidden");
    const boardOpen = !this.el.leaderboard.classList.contains("hidden");
    const garageOpen = !this.el.garage.classList.contains("hidden");
    const mpOpen = !this.el.multiplayer.classList.contains("hidden");
    const socialOpen = !document.getElementById("social-hub")?.classList.contains("hidden");
    const devOpen = !document.getElementById("dev-dash")?.classList.contains("hidden");
    return (
      !this.running &&
      !this.finished &&
      !this.paused &&
      (!this.el.overlay.classList.contains("hidden") ||
        mapOpen ||
        boardOpen ||
        garageOpen ||
        mpOpen ||
        !!socialOpen ||
        !!devOpen)
    );
  }

  private openGarage() {
    this.el.mapSelect.classList.add("hidden");
    this.el.leaderboard.classList.add("hidden");
    this.el.multiplayer.classList.add("hidden");
    document.getElementById("social-hub")?.classList.add("hidden");
    document.getElementById("dev-dash")?.classList.add("hidden");
    this.garage = loadGarage();
    this.closeGarageSwatchPalettes();
    this.syncGarageUi();
    this.el.garage.classList.remove("hidden");
    this.syncMuteBtn();
    // Reveal bird button for the dev profile only.
    void this.devAccessAllowed().then((allowed) => this.syncGarageDevKinds(allowed));
  }

  private closeGarage(save: boolean) {
    this.closeGarageSwatchPalettes();
    if (save) {
      this.garage = saveGarage({
        kind: this.garage.kind,
        primary: parseHexColor(this.el.garagePrimary.value, this.garage.primary),
        accent: parseHexColor(this.el.garageAccent.value, this.garage.accent),
      });
      this.applyGarageToWorld(true);
    } else {
      this.garage = loadGarage();
    }
    this.el.garage.classList.add("hidden");
    this.audio.playMenuMusic();
    this.syncMuteBtn();
  }

  private setGarageKind(kind: VehicleKind) {
    this.garage.kind = kind;
    this.syncGarageUi();
  }

  private syncGarageUi() {
    document.getElementById("garage-kind-car")?.classList.toggle("is-active", this.garage.kind === "car");
    document.getElementById("garage-kind-bike")?.classList.toggle("is-active", this.garage.kind === "bike");
    document.getElementById("garage-kind-bird")?.classList.toggle("is-active", this.garage.kind === "bird");
    this.el.garagePrimary.value = hexColor(this.garage.primary);
    this.el.garageAccent.value = hexColor(this.garage.accent);
    this.syncGarageSwatches();
    const hint = document.getElementById("garage-hint");
    if (hint) {
      const hints: Record<VehicleKind, string> = {
        car: "Car selected — same speed as bikes, AI rivals become cars",
        bike: "Bike selected — same speed as cars, AI rivals become bikes",
        bird: "Bird mode — WASD · Space up · C down · V look down · Shift boost",
      };
      hint.textContent = hints[this.garage.kind];
    }
    this.syncGarageSwatchPaletteActive();
  }

  private garageSwatchBtn(channel: "primary" | "accent"): HTMLButtonElement | null {
    const el = document.getElementById(channel === "primary" ? "garage-primary-swatch" : "garage-accent-swatch");
    return el instanceof HTMLButtonElement ? el : null;
  }

  private garageSwatchPalette(channel: "primary" | "accent"): HTMLElement | null {
    const el = document.getElementById(
      channel === "primary" ? "garage-primary-palette" : "garage-accent-palette",
    );
    return el instanceof HTMLElement ? el : null;
  }

  private syncGarageSwatches() {
    const primaryBtn = this.garageSwatchBtn("primary");
    const accentBtn = this.garageSwatchBtn("accent");
    if (primaryBtn) primaryBtn.style.background = hexColor(this.garage.primary);
    if (accentBtn) accentBtn.style.background = hexColor(this.garage.accent);
  }

  private setGarageChannel(channel: "primary" | "accent", color: number) {
    if (channel === "primary") this.garage.primary = color;
    else this.garage.accent = color;
    this.el.garagePrimary.value = hexColor(this.garage.primary);
    this.el.garageAccent.value = hexColor(this.garage.accent);
    this.syncGarageSwatches();
    this.syncGarageSwatchPaletteActive();
  }

  private closeGarageSwatchPalettes() {
    for (const channel of ["primary", "accent"] as const) {
      const palette = this.garageSwatchPalette(channel);
      const btn = this.garageSwatchBtn(channel);
      palette?.classList.add("hidden");
      btn?.setAttribute("aria-expanded", "false");
    }
  }

  private openGarageSwatchPalette(channel: "primary" | "accent") {
    for (const other of ["primary", "accent"] as const) {
      const palette = this.garageSwatchPalette(other);
      const btn = this.garageSwatchBtn(other);
      const open = other === channel;
      palette?.classList.toggle("hidden", !open);
      btn?.setAttribute("aria-expanded", open ? "true" : "false");
    }
    this.syncGarageSwatchPaletteActive();
  }

  private openNativeGarageColor(channel: "primary" | "accent") {
    this.closeGarageSwatchPalettes();
    const input = channel === "primary" ? this.el.garagePrimary : this.el.garageAccent;
    const picker = input as HTMLInputElement & { showPicker?: () => void };
    // Temporarily enable hit-testing so click()/showPicker can open the OS chooser.
    input.style.pointerEvents = "auto";
    try {
      if (typeof picker.showPicker === "function") picker.showPicker();
      else input.click();
    } catch {
      input.click();
    } finally {
      requestAnimationFrame(() => {
        input.style.pointerEvents = "";
      });
    }
  }

  private bindGarageColorPickers() {
    for (const channel of ["primary", "accent"] as const) {
      const btn = this.garageSwatchBtn(channel);
      const palette = this.garageSwatchPalette(channel);
      if (!btn || !palette) continue;

      palette.replaceChildren();
      for (const color of GARAGE_SWATCHES) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "garage-swatch-chip";
        chip.style.background = hexColor(color);
        chip.dataset.color = String(color);
        chip.title = hexColor(color);
        chip.setAttribute("role", "option");
        chip.onclick = (e) => {
          e.stopPropagation();
          this.setGarageChannel(channel, color);
          this.closeGarageSwatchPalettes();
        };
        palette.appendChild(chip);
      }

      btn.setAttribute("aria-expanded", "false");
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const open = palette.classList.contains("hidden");
        if (open) this.openGarageSwatchPalette(channel);
        else this.closeGarageSwatchPalettes();
      };
      btn.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.openNativeGarageColor(channel);
      };
    }

    this.el.garage.addEventListener("pointerdown", (e) => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      if (t instanceof Element && t.closest(".garage-color-field")) return;
      this.closeGarageSwatchPalettes();
    });
  }

  private syncGarageSwatchPaletteActive() {
    for (const channel of ["primary", "accent"] as const) {
      const palette = this.garageSwatchPalette(channel);
      if (!palette) continue;
      const current = channel === "primary" ? this.garage.primary : this.garage.accent;
      for (const el of palette.querySelectorAll(".garage-swatch-chip")) {
        if (!(el instanceof HTMLElement)) continue;
        el.classList.toggle("is-active", Number(el.dataset.color) === current);
      }
    }
  }

  private openMultiplayer(eventMode = false) {
    this.eventMode = eventMode;
    this.eventGameMode = "race";
    this.el.mapSelect.classList.add("hidden");
    this.el.leaderboard.classList.add("hidden");
    this.el.garage.classList.add("hidden");
    document.getElementById("social-hub")?.classList.add("hidden");
    document.getElementById("dev-dash")?.classList.add("hidden");
    this.garage = loadGarage();
    // Rooms are car/bike only — bird falls back to car for multiplayer create.
    this.mpCreateKind = this.garage.kind === "bike" ? "bike" : "car";
    this.mpCreateWeather = "dry";
    this.mpCreateTrackId = DEFAULT_TRACK_ID;
    // Create-room: Race / Battle only for Event Mode (plain MP is always Race).
    document.getElementById("mp-create-buyin-field")?.classList.toggle("hidden", !eventMode);
    document.getElementById("mp-event-mode-pick")?.classList.toggle("hidden", !eventMode);
    const modeLabel = document.getElementById("mp-race-mode-label");
    if (modeLabel) modeLabel.textContent = "Event type";
    this.syncEventGameModePickUi();
    this.syncEventBuyInLabel();
    const entryTitle = document.querySelector("#mp-entry h1");
    if (entryTitle) entryTitle.textContent = eventMode ? "EVENT MODE" : "MULTIPLAYER";
    const entryTagline = document.querySelector("#mp-entry .tagline");
    if (entryTagline) {
      entryTagline.textContent = eventMode
        ? "Buy-in sats · Race or Battle — set mode when you create the room"
        : "Create a private room or join with a password";
    }
    // Signed in → prefill the racer name from the Nostr profile (username, never
    // the npub); it may arrive a moment after the lobby opens. Guests start blank.
    const signedIn = !!getSession();
    const baseName = signedIn ? (this.nostrDisplayName() ?? getLocalDriverName() ?? "") : "";
    this.el.mpCreateName.value = baseName;
    this.el.mpJoinName.value = baseName;
    if (signedIn) {
      void this.nostrDisplayNameAsync().then((nostrName) => {
        if (!nostrName) return;
        if (this.el.mpCreateName.value === baseName) this.el.mpCreateName.value = nostrName;
        if (this.el.mpJoinName.value === baseName) this.el.mpJoinName.value = nostrName;
      });
    }
    this.el.mpCreatePass.value = "";
    this.el.mpJoinPass.value = "";
    if (!this.el.mpCreateRoom.value.trim()) this.el.mpCreateRoom.value = "circuit";
    if (!this.el.mpJoinRoom.value.trim()) this.el.mpJoinRoom.value = "circuit";
    this.el.mpCreateStatus.textContent = "Vehicle class and weather apply to everyone in the room";
    this.el.mpJoinStatus.textContent = "Vehicle class and weather are set by the host · garage paint still applies";
    this.refreshMpFriendInviteUi();
    this.showMpView("entry");
    this.el.multiplayer.classList.remove("hidden");
    this.syncMuteBtn();
  }

  /**
   * Deep-link / organize invite: open multiplayer join with room+pass filled and
   * auto-attempt join after Nostr identity is ready.
   */
  joinFromInvite(opts: { room: string; password?: string; eventMode?: boolean }): void {
    // JOIN is a user gesture — clipboard usually works. Secure any Event payout
    // still sitting only on #finish before we tear down that socket / race.
    this.preserveDisplayedEventPayout({ announce: true });
    void this.unlockAndMaybeMenuMusic()
      .then(() => ensureNostrLogin("Sign in with Nostr to join the race room"))
      .then(async (session) => {
        if (!session) return;
        this.openMultiplayer(!!opts.eventMode);
        this.showMpView("join");
        const room = this.sanitizeRoomName(opts.room);
        this.el.mpJoinRoom.value = room;
        this.el.mpJoinPass.value = String(opts.password || "").slice(0, 32);
        const name =
          this.nostrDisplayName() ??
          (await this.nostrDisplayNameAsync()) ??
          getLocalDriverName() ??
          "";
        if (name) this.el.mpJoinName.value = name;
        if (!this.el.mpJoinName.value.trim()) {
          this.el.mpJoinStatus.textContent = "Enter a racer name, then join";
          this.el.mpJoinName.focus();
          return;
        }
        await this.joinMultiplayerRoom();
      });
  }

  /** Host a lobby from Friends → Invite (after DMing friends the room). */
  hostLobbyFromInvite(opts: { room: string; password?: string }): void {
    void this.unlockAndMaybeMenuMusic()
      .then(() => ensureNostrLogin("Sign in with Nostr to host a lobby"))
      .then(async (session) => {
        if (!session) return;
        this.openMultiplayer(false);
        this.showMpView("create");
        const room = this.sanitizeRoomName(opts.room);
        this.el.mpCreateRoom.value = room;
        this.el.mpCreatePass.value = String(opts.password || "").slice(0, 32);
        const name =
          this.nostrDisplayName() ??
          (await this.nostrDisplayNameAsync()) ??
          getLocalDriverName() ??
          "";
        if (name) this.el.mpCreateName.value = name;
        if (!this.el.mpCreateName.value.trim()) {
          this.el.mpCreateStatus.textContent = "Enter a racer name, then create";
          this.el.mpCreateName.focus();
          return;
        }
        await this.createMultiplayerRoom();
      });
  }

  private closeMultiplayer() {
    this.expectingLobby = false;
    this.inLobby = false;
    this.online = false;
    this.eventMode = false;
    this.eventGameMode = "race";
    this.clearBattleCubes();
    this.lobbyPlayers = [];
    this.net.disconnect();
    this.clearRemotes();
    this.el.netStatus.classList.add("hidden");
    this.el.mpLobbyFeed.innerHTML = "";
    document.getElementById("mp-buyin")?.classList.add("hidden");
    document.getElementById("mp-event-mode-pick")?.classList.add("hidden");
    this.el.multiplayer.classList.add("hidden");
    this.showMpView("entry");
    // Lobby flow hides the home overlay — always restore it when leaving MP.
    this.el.overlay.classList.remove("hidden");
    this.clearMenuWeatherPreview();
    this.audio.playMenuMusic();
    this.syncMuteBtn();
  }

  /** Back from create/join while connecting — drop the socket so a late welcome can't yank you in. */
  private cancelMpConnect(view: "entry" | "create" | "join") {
    this.expectingLobby = false;
    this.inLobby = false;
    this.online = false;
    this.net.disconnect();
    this.clearRemotes();
    this.el.netStatus.classList.add("hidden");
    this.showMpView(view);
    this.syncMuteBtn();
  }

  private showMpView(view: "entry" | "create" | "join" | "lobby") {
    this.el.mpEntry.classList.toggle("hidden", view !== "entry");
    this.el.mpCreate.classList.toggle("hidden", view !== "create");
    this.el.mpJoin.classList.toggle("hidden", view !== "join");
    this.el.mpLobby.classList.toggle("hidden", view !== "lobby");
    if (view === "create") {
      this.syncMpCreateKindUi();
      this.syncMpCreateWeatherUi();
      this.renderMpCreateTracks();
      // Fresh picks each time you open Create — never carry over a full list.
      this.mpInviteSelected.clear();
      this.refreshMpFriendInviteUi();
      this.applyMenuWeatherPreview(this.mpCreateWeather);
    } else if (view === "lobby") {
      // Keep host choice / room weather visible behind the lobby panel
      this.applyMenuWeatherPreview(normalizeWeatherMode(this.net.weather || this.mpCreateWeather));
    } else {
      // Left create/lobby flow (entry or join) — don't leave rain/night stuck on the menu
      this.clearMenuWeatherPreview();
    }
    this.syncMuteBtn();
  }

  private setMpCreateKind(kind: NetVehicleKind) {
    this.mpCreateKind = kind;
    this.syncMpCreateKindUi();
  }

  private syncMpCreateKindUi() {
    document.getElementById("mp-create-kind-car")?.classList.toggle("is-active", this.mpCreateKind === "car");
    document.getElementById("mp-create-kind-bike")?.classList.toggle("is-active", this.mpCreateKind === "bike");
  }

  private setMpCreateWeather(mode: WeatherMode) {
    this.mpCreateWeather = normalizeWeatherMode(mode);
    this.syncMpCreateWeatherUi();
    this.applyMenuWeatherPreview(this.mpCreateWeather);
  }

  private syncMpCreateWeatherUi() {
    document.getElementById("mp-create-weather-dry")?.classList.toggle("is-active", this.mpCreateWeather === "dry");
    document.getElementById("mp-create-weather-rain")?.classList.toggle("is-active", this.mpCreateWeather === "rain");
    document.getElementById("mp-create-weather-night")?.classList.toggle("is-active", this.mpCreateWeather === "night");
  }

  /** Immediate visual weather on the home/menu track (create room + lobby). */
  private applyMenuWeatherPreview(mode: WeatherMode) {
    if (!this.weather || this.running) return;
    this.mpWeatherPreview = true;
    this.weather.setParticlesEnabled(true);
    this.weather.setMode(normalizeWeatherMode(mode));
  }

  private clearMenuWeatherPreview() {
    if (!this.weather || this.running) return;
    this.mpWeatherPreview = false;
    this.weather.setMode("dry");
  }

  private renderMpCreateTracks() {
    this.renderMapGrid(this.el.mpCreateTrackGrid, this.mpCreateTrackId, (trackId) => {
      this.mpCreateTrackId = trackId;
      this.renderMpCreateTracks();
    });
  }

  private setMpFormStatus(text: string) {
    if (!this.el.mpCreate.classList.contains("hidden")) this.el.mpCreateStatus.textContent = text;
    if (!this.el.mpJoin.classList.contains("hidden")) this.el.mpJoinStatus.textContent = text;
  }

  private sanitizeRoomName(raw: string): string {
    return raw.replace(/[^\w\- ]/g, "").trim().slice(0, 24) || "circuit";
  }

  /** Board-safe version of a Nostr profile name — null when there is no usable name. */
  private profileNameToBoard(name: string | undefined): string | null {
    if (!name) return null;
    const cleaned = sanitizeDriverName(name);
    return cleaned === "RACER" ? null : cleaned;
  }

  /** Username from the signed-in Nostr profile — never the npub. */
  private nostrDisplayName(): string | null {
    const session = getSession();
    if (!session) return null;
    const profile = getCurrentProfile();
    return this.profileNameToBoard(profile?.displayName || profile?.name);
  }

  /** Await the profile (cached after first fetch) so the username lands — not the npub. */
  private async nostrDisplayNameAsync(): Promise<string | null> {
    const session = getSession();
    if (!session) return null;
    const profile = await fetchProfile(session.pubkey);
    return this.profileNameToBoard(profile?.displayName || profile?.name);
  }

  private syncMpInviteToggleLabel() {
    const panel = document.getElementById("mp-send-friends-panel");
    const toggle = document.getElementById("mp-send-friends-toggle");
    if (!toggle) return;
    const open = !!panel && !panel.classList.contains("hidden");
    if (open) {
      toggle.textContent = "HIDE FRIENDS";
      return;
    }
    const n = this.mpInviteSelected.size;
    toggle.textContent = n > 0 ? `INVITE FRIENDS (${n})` : "INVITE FRIENDS";
  }

  private refreshMpFriendInviteUi() {
    const wrap = document.getElementById("mp-send-friends-wrap");
    const list = document.getElementById("mp-send-friends-list");
    const panel = document.getElementById("mp-send-friends-panel");
    if (!wrap || !list) return;
    const session = getSession();
    if (!session) {
      wrap.classList.add("hidden");
      panel?.classList.add("hidden");
      list.innerHTML = "";
      this.mpInviteSelected.clear();
      return;
    }

    const render = (friends: ReturnType<typeof listFriends>) => {
      if (!friends.length) {
        wrap.classList.add("hidden");
        panel?.classList.add("hidden");
        list.innerHTML = "";
        this.mpInviteSelected.clear();
        this.syncMpInviteToggleLabel();
        return;
      }
      wrap.classList.remove("hidden");
      // Drop stale picks that are no longer friends.
      const allowed = new Set(friends.map((f) => f.pubkey));
      for (const pk of [...this.mpInviteSelected]) {
        if (!allowed.has(pk)) this.mpInviteSelected.delete(pk);
      }
      list.innerHTML = friends
        .map((f) => {
          const on = this.mpInviteSelected.has(f.pubkey);
          const label = (f.name || "FRIEND").toUpperCase();
          return `<button type="button" class="mp-send-friend${on ? " is-selected" : ""}" data-invite-pk="${f.pubkey}" aria-pressed="${on ? "true" : "false"}"><span class="mp-send-friend-name">${escapeHtml(label)}</span></button>`;
        })
        .join("");
      this.syncMpInviteToggleLabel();
    };

    render(listFriends(session.pubkey));
    void refreshFriendDisplayNames(session.pubkey).then((friends) => {
      if (document.getElementById("mp-send-friends-list") !== list) return;
      render(friends);
    });
  }

  private selectedMpInviteFriends(): string[] {
    // Trust only buttons currently marked selected in the create panel — never
    // expand to the full friends list.
    const list = document.getElementById("mp-send-friends-list");
    const fromDom = list
      ? [...list.querySelectorAll<HTMLButtonElement>("button.mp-send-friend.is-selected[data-invite-pk]")]
          .map((b) => (b.dataset.invitePk || "").toLowerCase())
          .filter((pk) => /^[0-9a-f]{64}$/.test(pk))
      : [];
    const allowed = new Set(fromDom);
    // Keep Set in sync with the visible selection.
    for (const pk of [...this.mpInviteSelected]) {
      if (!allowed.has(pk)) this.mpInviteSelected.delete(pk);
    }
    for (const pk of fromDom) this.mpInviteSelected.add(pk);
    return [...new Set(fromDom)];
  }

  private async createMultiplayerRoom() {
    const typed = this.el.mpCreateName.value.trim();
    if (!typed) {
      this.el.mpCreateStatus.textContent = "Enter a racer name";
      this.el.mpCreateName.focus();
      return;
    }
    const name = sanitizeDriverName(typed);
    this.el.mpCreateName.value = name;
    saveLocalDriverName(name);
    const room = this.sanitizeRoomName(this.el.mpCreateRoom.value);
    this.el.mpCreateRoom.value = room;
    const password = this.el.mpCreatePass.value.slice(0, 32);
    const maxPlayers = Math.max(2, Math.min(6, Number(this.el.mpCreateMax.value) || 4));
    this.el.mpCreateMax.value = String(maxPlayers);
    // Event Mode: validate the host-chosen buy-in before creating the room.
    let eventBuyInSats: number | undefined;
    if (this.eventMode) {
      const raw = Math.round(Number((document.getElementById("mp-create-buyin") as HTMLInputElement).value));
      if (!Number.isFinite(raw) || raw < 1) {
        this.el.mpCreateStatus.textContent = "Enter a buy-in of at least 1 sat";
        return;
      }
      eventBuyInSats = Math.min(1_000_000, raw);
      (document.getElementById("mp-create-buyin") as HTMLInputElement).value = String(eventBuyInSats);
    }

    const inviteTargets = this.selectedMpInviteFriends();
    if (inviteTargets.length) {
      const session = getSession();
      const names = session
        ? inviteTargets.map((pk) => {
            const f = listFriends(session.pubkey).find((row) => row.pubkey === pk);
            return (f?.name || "FRIEND").toUpperCase();
          })
        : [];
      this.el.mpCreateStatus.textContent = `Inviting ${names.join(", ") || `${inviteTargets.length} friend(s)`}…`;
      try {
        const result = await sendGameInvites({
          room,
          password,
          trackId: this.mpCreateTrackId,
          fromName: name,
          friendPubkeys: inviteTargets,
        });
        if (result.sent > 0) {
          this.showToast(
            result.sent === 1
              ? `Lobby request sent to ${names[0] || "friend"}`
              : `Lobby request sent to ${result.sent} friends`,
          );
          this.mpInviteSelected.clear();
          this.refreshMpFriendInviteUi();
        }
        if (result.failed.length) {
          this.showToast(`${result.failed.length} invite${result.failed.length === 1 ? "" : "s"} failed`);
        }
      } catch (err) {
        this.el.mpCreateStatus.textContent = err instanceof Error ? err.message : "Could not send invites";
        return;
      }
    }

    this.el.mpCreateStatus.textContent = "Creating room…";
    await this.unlockAudioBounded();
    this.audio.stopMenuMusic();
    this.garage = { ...loadGarage(), kind: this.mpCreateKind };
    this.solo = false;
    this.practice = false;
    this.clearRemotes();
    this.expectingLobby = true;
    this.el.netStatus.classList.remove("hidden");
    this.setNetStatus("Creating room…", "ok");
    this.net.createRoom({
      name,
      room,
      password,
      maxPlayers,
      trackId: this.mpCreateTrackId,
      kind: this.mpCreateKind,
      weather: this.mpCreateWeather,
      color: this.garage.primary,
      accent: this.garage.accent,
      pubkey: getSession()?.pubkey,
      eventBuyInSats,
      eventGameMode: this.eventMode ? this.eventGameMode : undefined,
    });
  }

  private setEventGameModePick(mode: EventGameMode) {
    // Battle is Event-only — ignore if somehow picked in plain MP.
    if (mode === "battle" && !this.eventMode) return;
    this.eventGameMode = mode;
    this.syncEventGameModePickUi();
    this.syncEventBuyInLabel();
  }

  private syncEventGameModePickUi() {
    const race = document.getElementById("mp-event-pick-race");
    const battle = document.getElementById("mp-event-pick-battle");
    race?.classList.toggle("is-active", this.eventGameMode === "race");
    battle?.classList.toggle("is-active", this.eventGameMode === "battle");
    const hint = document.getElementById("mp-race-mode-hint");
    if (hint) {
      hint.textContent =
        this.eventGameMode === "battle"
          ? "Money cubes share the pot · race still crowns a winner"
          : "First to finish 3 laps";
    }
  }

  private syncEventBuyInLabel() {
    const label = document.getElementById("mp-create-buyin-label");
    if (!label) return;
    label.textContent =
      this.eventGameMode === "battle"
        ? "Buy-in per racer (real sats) · item boxes share the pot"
        : "Buy-in per racer (real sats) · winner takes the pot";
  }

  private async joinMultiplayerRoom() {
    const typed = this.el.mpJoinName.value.trim();
    if (!typed) {
      this.el.mpJoinStatus.textContent = "Enter a racer name";
      this.el.mpJoinName.focus();
      return;
    }
    const name = sanitizeDriverName(typed);
    this.el.mpJoinName.value = name;
    saveLocalDriverName(name);
    const room = this.sanitizeRoomName(this.el.mpJoinRoom.value);
    this.el.mpJoinRoom.value = room;
    const password = this.el.mpJoinPass.value.slice(0, 32);
    this.el.mpJoinStatus.textContent = "Joining room…";
    await this.unlockAudioBounded();
    this.audio.stopMenuMusic();
    // Colors from garage; vehicle kind is forced by the host/room on welcome.
    this.garage = loadGarage();
    this.solo = false;
    this.practice = false;
    this.clearRemotes();
    this.expectingLobby = true;
    this.el.netStatus.classList.remove("hidden");
    this.setNetStatus("Joining room…", "ok");
    this.net.joinRoom({
      name,
      room,
      password,
      color: this.garage.primary,
      accent: this.garage.accent,
      pubkey: getSession()?.pubkey,
      eventMode: this.eventMode,
    });
  }

  private async leaveLobby() {
    // Paid Event lobby: ask server for a Cashu refund before tearing down the socket.
    const event = this.net.event;
    const paid = !!event && !!this.net.id && event.paidIds.includes(this.net.id);
    let refund: { ok: boolean; token?: string; sats?: number; error?: string } | null = null;
    if (this.inLobby && paid && this.net.connected) {
      this.el.mpStatus.textContent = "Refunding buy-in…";
      refund = await this.net.leaveRoom(4_000);
    }
    // Leave room → back to the main home menu (not a blank overlay).
    this.closeMultiplayer();
    if (refund) this.onBuyInRefund(refund);
  }

  /** Show / copy a lobby buy-in refund token after leave. */
  private onBuyInRefund(result: {
    ok: boolean;
    token?: string;
    sats?: number;
    mock?: boolean;
    error?: string;
  }) {
    if (!result.ok) {
      this.showToast(result.error || "Buy-in refund failed");
      return;
    }
    const sats = Math.max(0, Math.round(result.sats || 0));
    const token = String(result.token || "").trim();
    if (!token) {
      if (sats > 0) this.showToast(`Refunded ${sats} sats`);
      return;
    }
    this.showToast(`Buy-in refund · ${sats} sats — token copied`);
    void navigator.clipboard?.writeText(token).catch(() => {
      /* ignore — toast still tells them it refunded */
    });
  }

  private upsertLobbyPlayer(player: PlayerPose) {
    const i = this.lobbyPlayers.findIndex((p) => p.id === player.id);
    if (i >= 0) this.lobbyPlayers[i] = player;
    else this.lobbyPlayers.push(player);
    this.renderLobby();
  }

  private pushLobbyNotice(text: string) {
    if (!this.inLobby) return;
    const line = document.createElement("div");
    line.className = "mp-feed-line";
    line.textContent = text;
    this.el.mpLobbyFeed.appendChild(line);
    this.el.mpLobbyFeed.scrollTop = this.el.mpLobbyFeed.scrollHeight;
    while (this.el.mpLobbyFeed.children.length > 12) {
      this.el.mpLobbyFeed.firstElementChild?.remove();
    }
  }

  /** Compact race notice — top-center stack, max 3 visible. */
  private showToast(text: string) {
    const stack = document.getElementById("toast-stack");
    if (!stack) return;
    const cleaned = String(text || "").trim();
    if (!cleaned) return;
    while (stack.children.length >= 3) stack.firstElementChild?.remove();
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.setAttribute("role", "status");
    toast.textContent = cleaned;
    stack.appendChild(toast);
    setTimeout(() => toast.classList.add("toast-out"), 2800);
    setTimeout(() => toast.remove(), 3300);
  }

  /** Public toast for social hub / deep-link notices. */
  notify(text: string) {
    this.showToast(text);
  }

  /** True while a race (or countdown) is actively running. */
  isInRace(): boolean {
    return this.running && !this.finished;
  }

  /** Cashu token currently shown on the Event finish checkout (if any). */
  private displayedEventPayoutToken(): string {
    const out = document.getElementById("event-payout-token") as HTMLInputElement | null;
    return String(out?.value || "").trim();
  }

  /** Write a claimed payout to localStorage (server will not resend it). */
  private persistEventPayoutToken(token: string): void {
    const cleaned = String(token || "").trim();
    if (!cleaned) return;
    try {
      localStorage.setItem(
        EVENT_PAYOUT_STORAGE_KEY,
        JSON.stringify({ token: cleaned, at: Date.now() }),
      );
    } catch {
      /* private mode / quota */
    }
  }

  /**
   * Claimed Event payouts live only in the finish DOM until COPY. Lobby-invite
   * JOIN leaves #finish visible, then the next host startRace hides it — without
   * this, the bearer token is gone and claimPot returns "already claimed".
   */
  private preserveDisplayedEventPayout(opts: { announce?: boolean } = {}): boolean {
    const token = this.displayedEventPayoutToken();
    if (!token) return false;
    this.persistEventPayoutToken(token);
    if (opts.announce) {
      void navigator.clipboard?.writeText(token).then(
        () => this.showToast("Payout token copied — paste into cashu.me"),
        () => this.showToast("Payout token saved — copy it from the finish screen if still open"),
      );
    } else {
      void navigator.clipboard?.writeText(token).catch(() => {
        /* no user gesture (e.g. startRace) — localStorage backup remains */
      });
    }
    return true;
  }

  private renderLobby() {
    const trackName = getTrackDef(this.net.trackId || this.mpCreateTrackId).name;
    const vehicle = this.net.kind === "bike" ? "BIKES" : "CARS";
    const weather =
      this.net.weather === "rain" ? "RAIN" : this.net.weather === "night" ? "NIGHT" : "DRY";
    const event = this.net.event;
    const raceMode = this.net.raceMode || event?.mode || "race";
    const modeTag = raceMode === "battle" ? "BATTLE" : "RACE";
    this.el.mpLobbyTitle.textContent = this.net.room.toUpperCase();
    this.el.mpLobbyMeta.textContent = `${trackName} · ${modeTag} · ${vehicle} · ${weather} · ${this.lobbyPlayers.length}/${this.net.maxPlayers}`;
    this.el.mpLobbyPlayers.innerHTML = this.lobbyPlayers
      .map((p) => {
        const host = p.id === this.net.hostId ? "HOST" : "RACER";
        const you = p.id === this.net.id ? " (you)" : "";
        const verified = p.pubkey
          ? `<span class="board-verified" title="Nostr-signed · ${shortNpub(p.pubkey)}">✓</span>`
          : "";
        const payBadge = event
          ? event.paidIds.includes(p.id)
            ? `<span class="mp-paid-badge">PAID</span>`
            : `<span class="mp-unpaid-badge">UNPAID</span>`
          : "";
        const color = `#${(p.color >>> 0).toString(16).padStart(6, "0")}`;
        return `<li><span class="mp-name-row"><span class="mp-swatch" style="background:${color}"></span><span>${escapeHtml(p.name)}${you}${verified}</span></span><span class="mp-role">${host}${payBadge}</span></li>`;
      })
      .join("");

    // Event Mode: buy-in banner + my invoice state + start gate until all paid
    const buyin = document.getElementById("mp-buyin");
    if (buyin) buyin.classList.toggle("hidden", !event);
    if (event) {
      if (event.mode === "battle" || event.mode === "race") {
        this.eventGameMode = event.mode;
      }
      const banner = document.getElementById("mp-buyin-banner");
      if (banner) {
        const fee = event.feeSats ?? 0;
        const modeTag = event.mode === "battle" ? "BATTLE · " : "RACE · ";
        const potNote = event.mode === "battle" ? " · BOXES SHARE THE POT" : "";
        banner.textContent = fee
          ? `${modeTag}BUY-IN ${event.buyInSats} SATS + ${fee} SAT MINT FEE · POT ${event.buyInSats * this.lobbyPlayers.length} SATS${potNote}`
          : `${modeTag}BUY-IN ${event.buyInSats} SATS · POT ${event.buyInSats * this.lobbyPlayers.length} SATS${potNote}`;
      }
      const minePaid = event.paidIds.includes(this.net.id);
      const box = document.getElementById("mp-invoice-box");
      if (box) box.classList.toggle("is-paid", minePaid);
      const status = document.getElementById("mp-invoice-status");
      if (status && minePaid) {
        status.textContent = "PAID ✓";
        status.classList.add("is-paid");
      }
      // Paid players can leave — server refunds the buy-in while still in lobby.
      document.getElementById("mp-lobby-leave")?.classList.remove("hidden");
    } else {
      document.getElementById("mp-lobby-leave")?.classList.remove("hidden");
    }

    const host = this.net.isHost;
    const paidCount = event ? this.lobbyPlayers.filter((p) => event.paidIds.includes(p.id)).length : 0;
    const unpaidNames = event
      ? this.lobbyPlayers.filter((p) => !event.paidIds.includes(p.id)).map((p) => p.name)
      : [];
    const allPaid = !event || (this.lobbyPlayers.length > 0 && paidCount === this.lobbyPlayers.length);
    this.el.mpStartBtn.classList.toggle("hidden", !host);
    this.el.mpStartBtn.disabled = !host || !allPaid;
    this.el.mpStartBtn.textContent = "START RACE";
    const unpaidNote = unpaidNames.length ? ` — waiting on ${unpaidNames.join(", ")}` : "";
    this.el.mpStatus.textContent = host
      ? allPaid
        ? "All buy-ins paid — start when ready"
        : `Waiting for buy-ins (${paidCount}/${this.lobbyPlayers.length} paid)${unpaidNote}`
      : event
        ? allPaid
          ? "All paid — waiting for host to start…"
          : `Waiting for buy-ins (${paidCount}/${this.lobbyPlayers.length} paid)${unpaidNote}`
        : "Waiting for host to start the race…";
  }

  /** Event Mode: show my buy-in (Cashu creqA QR + optional Lightning invoice). */
  private showBuyInInvoice(
    paymentRequest: string,
    amountSats: number,
    mock: boolean,
    buyInSats?: number,
    feeSats?: number,
    bolt11?: string,
  ) {
    this.buyInInvoice = {
      paymentRequest,
      bolt11: String(bolt11 || "").trim(),
      amountSats,
      mock,
      buyInSats,
      feeSats,
    };
    this.buyInPayMethod = "cashu";
    this.renderBuyInInvoice();
    this.renderLobby();
  }

  private setBuyInPayMethod(method: "cashu" | "lightning") {
    if (method === "lightning" && !this.buyInInvoice?.bolt11) return;
    this.buyInPayMethod = method;
    this.renderBuyInInvoice();
  }

  private renderBuyInInvoice() {
    const inv = this.buyInInvoice;
    const box = document.getElementById("mp-invoice-box");
    if (!box || !inv) return;
    box.classList.remove("is-paid");
    const lightning = this.buyInPayMethod === "lightning" && !!inv.bolt11;
    const payload = lightning ? inv.bolt11 : inv.paymentRequest;
    const tabs = document.getElementById("mp-invoice-pay-tabs");
    tabs?.classList.toggle("hidden", inv.mock || !inv.bolt11);
    document.getElementById("mp-pay-cashu")?.classList.toggle("is-active", !lightning);
    document.getElementById("mp-pay-ln")?.classList.toggle("is-active", lightning);
    const field = document.getElementById("mp-invoice-bolt11") as HTMLInputElement | null;
    if (field) {
      field.value = payload;
      field.setAttribute("aria-label", lightning ? "Lightning invoice" : "Cashu payment request");
    }
    const copyBtn = document.getElementById("mp-invoice-copy");
    if (copyBtn) copyBtn.textContent = lightning ? "COPY INVOICE" : "COPY REQUEST";
    const status = document.getElementById("mp-invoice-status");
    if (status) {
      status.textContent = inv.mock
        ? "Dev mode — auto-pays in a few seconds"
        : lightning
          ? `Pay ${inv.amountSats} sats over Lightning — minted as Cashu on Cubabitcoin`
          : inv.feeSats
            ? `Pay ${inv.amountSats} sats (${inv.buyInSats} buy-in + ${inv.feeSats} mint fee) — cashu.me`
            : "Scan with cashu.me — real Bitcoin sats";
      status.classList.remove("is-paid");
    }
    const tokenInput = document.getElementById("mp-token-input") as HTMLInputElement | null;
    if (tokenInput) {
      tokenInput.value = "";
      tokenInput.placeholder = inv.mock ? "cashuA…" : `cashuA token of ${inv.amountSats} sats from Cubabitcoin…`;
    }
    const qr = document.getElementById("mp-invoice-qr") as HTMLImageElement | null;
    if (qr) {
      // bolt11 / creqB are bech32 (uppercase QRs scan denser). creqA is case-sensitive base64.
      const qrText = /^(lnbc|creqb)/i.test(payload) ? payload.toUpperCase() : payload;
      void qrCode().then((QRCode) =>
        QRCode.toDataURL(qrText, { width: 168, margin: 1, errorCorrectionLevel: "M" })
          .then((url) => {
            qr.src = url;
            qr.alt = lightning ? "Lightning invoice QR code" : "Cashu payment request QR code";
          })
          .catch(() => undefined),
      );
    }
  }

  /** Manual fallback: paste a cashuA token instead of scanning the payment request. */
  private submitBuyInToken() {
    const input = document.getElementById("mp-token-input") as HTMLInputElement | null;
    const token = input?.value.trim() ?? "";
    if (!token) return;
    const status = document.getElementById("mp-invoice-status");
    if (status) status.textContent = "Checking token…";
    this.net.submitToken(token);
  }

  private copyBuyInInvoice() {
    const bolt = document.getElementById("mp-invoice-bolt11") as HTMLInputElement | null;
    const btn = document.getElementById("mp-invoice-copy");
    if (!bolt || !btn) return;
    void navigator.clipboard
      .writeText(bolt.value)
      .then(() => {
        btn.textContent = "COPIED ✓";
        setTimeout(() => {
          btn.textContent = this.buyInPayMethod === "lightning" ? "COPY INVOICE" : "COPY REQUEST";
        }, 1500);
      })
      .catch(() => bolt.select());
  }

  /** Pot figures for the winner's checkout: gross pot + the house-covered mint fee. */
  private eventPotBreakdown(event: EventRoomInfo) {
    const pot = event.potSats || event.buyInSats * Math.max(1, this.lobbyPlayers.length);
    const fee = Math.min(pot, Math.max(0, event.potFeeSats ?? 0));
    return { pot, fee };
  }

  /** Winner's checkout: pot breakdown, tip slider (default 2%), Cashu token claim. */
  private setupEventCheckout(event: EventRoomInfo) {
    // Re-painting checkout clears the input — keep any prior claimed token.
    this.preserveDisplayedEventPayout();
    const isBattle = event.mode === "battle";
    const myId = this.net.id;
    const claimable = isBattle
      ? Math.max(0, Math.round(event.battleClaimable?.[myId] ?? event.battleEarnings?.[myId] ?? 0))
      : 0;
    const alreadyClaimed = !!event.battleClaimedIds?.includes(myId);
    const title = document.getElementById("event-checkout-title");
    if (title) title.textContent = isBattle ? "YOUR SHARE" : "POT WON";
    const summary = document.getElementById("event-battle-summary");
    if (summary) {
      if (isBattle) {
        const earned = Math.max(0, Math.round(event.battleEarnings?.[myId] ?? 0));
        summary.textContent =
          claimable > 0
            ? `Battle haul ${earned} sats in cubes · claim ${claimable} sats`
            : "No cubes collected — nothing to claim";
        summary.classList.remove("hidden");
      } else {
        summary.classList.add("hidden");
        summary.textContent = "";
      }
    }
    const displayPot = isBattle ? claimable : this.eventPotBreakdown(event).pot;
    const potEl = document.getElementById("event-pot-sats");
    if (potEl) potEl.textContent = String(displayPot);
    const range = document.getElementById("event-tip-range") as HTMLInputElement | null;
    if (range) range.value = "2";
    const status = document.getElementById("event-payout-status");
    if (status) status.classList.add("hidden");
    document.getElementById("event-token-box")?.classList.add("hidden");
    const out = document.getElementById("event-payout-token") as HTMLInputElement | null;
    if (out) out.value = "";
    this.clearPayoutTokenQr();
    const claim = document.getElementById("event-claim-btn") as HTMLButtonElement | null;
    if (claim) {
      claim.textContent = isBattle ? "CLAIM SHARE" : "CLAIM POT";
      claim.disabled = displayPot <= 0 || alreadyClaimed;
    }
    this.updateEventTipBreakdown();
  }

  private updateEventTipBreakdown() {
    const event = this.net.event;
    if (!event) return;
    const isBattle = event.mode === "battle";
    const myId = this.net.id;
    const { pot: fullPot, fee: fullFee } = this.eventPotBreakdown(event);
    const claimable = isBattle
      ? Math.max(0, Math.round(event.battleClaimable?.[myId] ?? event.battleEarnings?.[myId] ?? 0))
      : fullPot;
    // Battle: mint fee estimate is shared across claimers — show a per-share slice.
    const fee = isBattle
      ? Math.min(
          claimable,
          Math.round(fullFee / Math.max(1, Object.values(event.battleClaimable ?? {}).filter((s) => s > 0).length || 1)),
        )
      : fullFee;
    const pot = isBattle ? claimable : fullPot;
    const range = document.getElementById("event-tip-range") as HTMLInputElement | null;
    const tipPercent = Math.max(0, Math.min(100, Number(range?.value ?? 2)));
    const label = document.getElementById("event-tip-label");
    if (label) label.textContent = `${tipPercent}%`;
    // Match server claim math: tip is capped so the mint send fee can still be paid;
    // fee comes out of the winner share, never out of the tip.
    const tipWanted = Math.floor((pot * tipPercent) / 100);
    const tipSats = Math.min(tipWanted, Math.max(0, pot - fee));
    const winnerSats = Math.max(0, pot - tipSats - fee);
    const winnerEl = document.getElementById("event-winner-sats");
    if (winnerEl) winnerEl.textContent = String(winnerSats);
    const tipEl = document.getElementById("event-tip-sats");
    if (tipEl) tipEl.textContent = String(tipSats);
    const feePart = document.getElementById("event-fee-part");
    if (feePart) feePart.classList.toggle("hidden", fee <= 0);
    const feeEl = document.getElementById("event-fee-sats");
    if (feeEl) feeEl.textContent = String(fee);
    const racers = Math.max(1, this.lobbyPlayers.length);
    const buyIn = event.buyInSats || 0;
    const buyInFee = event.feeSats ?? 0;
    const setText = (id: string, v: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = v;
    };
    setText("event-sched-n", String(racers));
    setText("event-sched-pay", String(buyIn + buyInFee));
    setText("event-sched-buyin", String(buyIn));
    setText("event-sched-infee", String(buyInFee));
    setText("event-sched-pot", String(isBattle ? pot : fullPot));
    setText("event-sched-tip", String(tipSats));
    setText("event-sched-you", String(winnerSats));
    setText("event-sched-outfee", String(fee));
    document.getElementById("event-sched-infee-row")?.classList.toggle("hidden", buyInFee <= 0);
    // Under 2% tip: gentle shame from the dev (winner keeps it all — c'mon).
    const guilt = document.getElementById("event-tip-guilt");
    if (guilt) guilt.classList.toggle("hidden", tipPercent >= 2);
  }

  private claimEventPot() {
    const status = document.getElementById("event-payout-status");
    const claim = document.getElementById("event-claim-btn") as HTMLButtonElement | null;
    const tipPercent = Number((document.getElementById("event-tip-range") as HTMLInputElement).value);
    if (!status) return;
    status.classList.remove("hidden", "nostr-error");
    status.textContent = "Sending your sats…";
    if (claim) claim.disabled = true;
    // Clear any previous payout token/QR while the new claim is in flight.
    this.preserveDisplayedEventPayout();
    const out = document.getElementById("event-payout-token") as HTMLInputElement | null;
    if (out) out.value = "";
    document.getElementById("event-token-box")?.classList.add("hidden");
    this.clearPayoutTokenQr();
    this.net.claimPot(tipPercent);
  }

  private onPayoutResult(result: {
    ok: boolean;
    token?: string;
    winnerSats?: number;
    tipSats?: number;
    feeSats?: number;
    tipCollected?: boolean;
    mock?: boolean;
    error?: string;
  }) {
    const status = document.getElementById("event-payout-status");
    const claim = document.getElementById("event-claim-btn") as HTMLButtonElement | null;
    if (!status) return;
    status.classList.remove("hidden");
    if (result.ok) {
      status.classList.remove("nostr-error");
      const tipNote = result.tipSats
        ? result.tipCollected
          ? ` · ${result.tipSats} sats tip auto-collected`
          : ` · ${result.tipSats} sats dev tip`
        : "";
      const feeNote = result.feeSats ? " · mint fee taken from the pot" : "";
      const token = String(result.token || "").trim();
      status.textContent = token
        ? `Paid! ${result.winnerSats} sats${tipNote}${feeNote} — scan the QR or paste the token into cashu.me`
        : `Paid! ${result.winnerSats} sats${tipNote}${feeNote}`;
      if (claim) claim.disabled = true;
      const out = document.getElementById("event-payout-token") as HTMLInputElement | null;
      if (out) out.value = token;
      // Persist as soon as the server hands us the bearer token — before any
      // invite JOIN / startRace can hide #finish.
      this.persistEventPayoutToken(token);
      if (token) {
        document.getElementById("event-token-box")?.classList.remove("hidden");
        void this.renderPayoutTokenQr(token);
      } else {
        document.getElementById("event-token-box")?.classList.add("hidden");
        this.clearPayoutTokenQr();
      }
    } else {
      status.classList.add("nostr-error");
      status.textContent = `Payout failed — ${result.error || "unknown error"}`;
      if (claim) claim.disabled = false;
      this.clearPayoutTokenQr();
    }
  }

  /**
   * Encode the cashuA/B payout for wallet scanning.
   * Copy field stays the raw token; QR uses the `cashu:` URI wallets deeplink on.
   */
  private async renderPayoutTokenQr(token: string) {
    const qr = document.getElementById("event-payout-qr") as HTMLImageElement | null;
    const wrap = document.getElementById("event-payout-qr-wrap");
    const note = document.getElementById("event-payout-qr-note");
    const hint = document.getElementById("event-token-hint");
    if (!qr) return;

    const raw = token.trim();
    if (!raw) {
      this.clearPayoutTokenQr();
      return;
    }

    // cashu.me deeplinks expect cashu:<token>; paste still uses raw.
    const payload = raw.startsWith("cashu:") ? raw : `cashu:${raw}`;

    const setNote = (text: string, show: boolean) => {
      if (!note) return;
      note.textContent = text;
      note.classList.toggle("hidden", !show);
    };
    const setHint = (text: string) => {
      if (hint) hint.textContent = text;
    };

    try {
      const QRCode = await qrCode();
      // Use scale (not width) so modules stay crisp integer pixels — width-resampling
      // made mid-size cashu tokens unscannable.
      const created = QRCode.create(payload, { errorCorrectionLevel: "L" });
      const modules = created.modules.size;
      const margin = 2;
      const maxPx = 640;
      let scale = 4;
      let px = (modules + margin * 2) * scale;
      if (px > maxPx) {
        scale = 3;
        px = (modules + margin * 2) * scale;
      }
      if (px > maxPx) {
        throw new Error("qr too dense for display");
      }
      const url = await QRCode.toDataURL(payload, {
        scale,
        margin,
        errorCorrectionLevel: "L",
      });

      // Ignore stale results if checkout was reset / a newer claim finished.
      const current = (document.getElementById("event-payout-token") as HTMLInputElement | null)
        ?.value;
      if (current !== raw) return;

      qr.src = url;
      qr.width = px;
      qr.height = px;
      qr.alt = "Cashu payout token QR code";
      wrap?.classList.remove("hidden");
      setNote("", false);
      setHint("Scan with cashu.me, or Receive → paste the token");
    } catch {
      // Token too large for a single QR (NUT-16 would need animated UR) — copy still works.
      const current = (document.getElementById("event-payout-token") as HTMLInputElement | null)
        ?.value;
      if (current !== raw) return;
      this.clearPayoutTokenQr();
      setNote("Token is too long for a QR — use COPY TOKEN instead", true);
      setHint("Receive → paste the token into cashu.me");
      const status = document.getElementById("event-payout-status");
      if (status && !status.classList.contains("nostr-error")) {
        status.textContent = status.textContent?.replace(
          " — scan the QR or paste the token into cashu.me",
          " — copy the token and paste it into cashu.me",
        ) ?? status.textContent;
      }
    }
  }

  private clearPayoutTokenQr() {
    const qr = document.getElementById("event-payout-qr") as HTMLImageElement | null;
    const wrap = document.getElementById("event-payout-qr-wrap");
    const note = document.getElementById("event-payout-qr-note");
    const hint = document.getElementById("event-token-hint");
    if (qr) {
      qr.removeAttribute("src");
      qr.alt = "Cashu payout token QR code";
    }
    wrap?.classList.add("hidden");
    if (note) {
      note.textContent = "";
      note.classList.add("hidden");
    }
    if (hint) {
      hint.textContent = "Scan with cashu.me, or Receive → paste the token";
    }
  }

  private async unlockAndMaybeMenuMusic() {
    await this.unlockAudioBounded();
    if (this.onHomeOrBoard()) this.audio.playMenuMusic();
  }

  /** Silhouette course picker for Test Drive — no text map names. */
  private openMapSelect() {
    this.el.leaderboard.classList.add("hidden");
    this.el.garage.classList.add("hidden");
    this.el.multiplayer.classList.add("hidden");
    document.getElementById("dev-dash")?.classList.add("hidden");
    this.el.mapSelectTitle.textContent = "TEST DRIVE";
    this.el.mapSelectTagline.textContent = "Choose a circuit";
    this.renderMapGrid(this.el.mapGrid, null, (trackId) => {
      void this.bootFromMenu({ practice: true, trackId });
    });
    this.el.overlay.classList.add("hidden");
    this.el.mapSelect.classList.remove("hidden");
    this.syncMuteBtn();
  }

  private closeMapSelect() {
    this.el.mapSelect.classList.add("hidden");
    this.el.overlay.classList.remove("hidden");
    this.syncMuteBtn();
  }

  /**
   * Fill a grid with minimap-style route thumbnails (outline only, no labels).
   * Clicking a thumb starts / selects that course.
   */
  private renderMapGrid(
    grid: HTMLElement,
    selectedId: string | null,
    onPick: (trackId: string) => void,
  ) {
    const asTabs = grid.getAttribute("role") === "tablist";
    grid.innerHTML = "";
    for (const def of TRACKS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "map-thumb";
      btn.setAttribute("role", asTabs ? "tab" : "option");
      // aria-label only — never shown as visible text on the picker
      btn.setAttribute("aria-label", def.name);
      btn.setAttribute("aria-selected", selectedId === def.id ? "true" : "false");
      if (asTabs) btn.tabIndex = selectedId === def.id ? 0 : -1;
      if (selectedId === def.id) btn.classList.add("selected");
      const canvas = document.createElement("canvas");
      btn.appendChild(canvas);
      btn.onclick = () => onPick(def.id);
      grid.appendChild(btn);
      // Draw after layout so clientWidth is valid
      requestAnimationFrame(() => {
        drawTrackPreview(canvas, def.id, { selected: selectedId === def.id });
      });
    }
  }

  /**
   * Dispose current track mesh and rebuild from a named path definition.
   * `menu: true` builds a lighter Forest Loop backdrop (no wildlife).
   */
  private setActiveTrack(trackId: string, opts?: { menu?: boolean; widthScale?: number }) {
    const menu = !!opts?.menu;
    const widthScale = Math.max(0.5, opts?.widthScale ?? 1);
    if (
      this.trackId === trackId &&
      this.track.id === trackId &&
      this.menuScenery === menu &&
      this.trackWidthScale === widthScale
    ) {
      return;
    }
    this.disposeWildlife();
    disposeTrack(this.track);
    this.track = createTrack(trackId, {
      sceneryScale: menu ? MENU_SCENERY_SCALE : 1,
      widthScale,
    });
    this.trackId = this.track.id;
    this.boardTrackId = this.track.id;
    this.menuScenery = menu;
    this.trackWidthScale = widthScale;
    this.scene.add(this.track.group);
    this.weather?.setTrackRoot(this.track.group);
    if (!menu) this.syncWildlife();
    // Invalidate minimap bake — new path reference
    this.minimapPath = null;
    this.minimapPts = [];
    this.minimapTrackKey = "";
    this.stickyT = new WeakMap();
  }

  /** Spawn the track's wildlife herd (cows/goats/pigeons/deer/crabs/snakes). */
  private syncWildlife() {
    this.disposeWildlife();
    const seed = this.online ? this.onlineAnimalSeed : hashAnimalSeed(String(Math.random()));
    const herd = WildlifeHerd.createForTrack(this.track.id, this.track.path, seed);
    if (!herd) return;
    this.wildlife = herd;
    this.scene.add(herd.group);
  }

  private disposeWildlife() {
    this.wildlife?.dispose();
    this.wildlife = null;
  }

  /** Animate wildlife + hits. Player and offline AI rivals both take slowdown. */
  private updateWildlife(dt: number) {
    if (!this.wildlife || !this.player) return;
    // Bird scout ignores wildlife collisions — you're inspecting, not racing.
    if (this.player.mesh.userData.kind === "bird") {
      this.wildlife.update(dt, [], undefined, { halfRate: this.perf.wildlifeHalfRate });
      return;
    }
    const pack = this._wildlifePack;
    pack.length = 0;
    pack.push(this.player);
    // Offline races / practice with AI — rivals share the same hit slowdown.
    if (!this.online && !this.solo) {
      for (const r of this.rivals) {
        if (r.disabledUntil > 0) continue;
        pack.push(r.vehicle);
      }
    }
    const elapsedSec =
      this.online && this.raceStart > 0 && !this.gridHeld ? (this.raceNow() - this.raceStart) / 1000 : -1;
    const opts = { halfRate: this.perf.wildlifeHalfRate };
    if (elapsedSec >= 0) {
      this.wildlife.syncShared(elapsedSec, dt, pack, (info) => {
        this.audio.playBoom();
        if (info.target === this.player) this.showAnimalHit(info.name);
      }, opts);
      return;
    }
    this.wildlife.update(dt, pack, (info) => {
      this.audio.playBoom();
      if (info.target === this.player) this.showAnimalHit(info.name);
    }, opts);
  }

  private showAnimalHit(name: string) {
    const el = this.el.animalHit;
    el.textContent = `${name}!`;
    // Restart enter animation without a forced layout reflow (offsetWidth hitch).
    el.classList.add("hidden");
    el.style.animation = "none";
    requestAnimationFrame(() => {
      el.classList.remove("hidden");
      el.style.animation = "";
    });
    this.animalHitUntil = performance.now() + 1200;
  }

  private updateAnimalHit() {
    if (this.animalHitUntil <= 0) return;
    if (performance.now() >= this.animalHitUntil) {
      this.animalHitUntil = 0;
      this.el.animalHit.classList.add("hidden");
    }
  }

  private hideAnimalHit() {
    this.animalHitUntil = 0;
    this.el.animalHit.classList.add("hidden");
  }

  /** Menu Start / Test Drive / Solo — unlock audio, leave online, start session. */
  private async bootFromMenu(
    opts: {
      practice?: boolean;
      solo?: boolean;
      trackId?: string;
    } = {},
  ) {
    try {
      await this.unlockAudioBounded();
      this.audio.stopMenuMusic();
      this.online = false;
      this.net.disconnect();
      this.clearRemotes();
      this.el.netStatus.classList.add("hidden");
      this.el.leaderboard.classList.add("hidden");
      this.el.mapSelect.classList.add("hidden");
      this.el.garage.classList.add("hidden");
      this.el.multiplayer.classList.add("hidden");
      document.getElementById("dev-dash")?.classList.add("hidden");
      closeSocialHub();
      closeControlsHelp();
      closeHomeInstructions();
      document.getElementById("home-settings")?.classList.add("hidden");
      document.getElementById("feedback-compose")?.classList.add("hidden");
      document.getElementById("nostr-login")?.classList.add("hidden");
      this.startRace(opts);
    } catch (err) {
      this.notify(err instanceof Error ? err.message : "Could not start the race");
    }
  }

  /** A stuck audio device must not freeze the menu. Laptops resume well inside this. */
  private async unlockAudioBounded() {
    await Promise.race([
      this.audio.unlock(),
      new Promise<void>((resolve) => setTimeout(resolve, 700)),
    ]);
  }

  private goHome() {
    // HOME hides #finish — capture any unpaid-copy Event token first.
    this.preserveDisplayedEventPayout({
      announce: !this.el.finish.classList.contains("hidden"),
    });
    this.running = false;
    this.finished = false;
    this.paused = false;
    this.practice = false;
    this.solo = false;
    this.online = false;
    this.inLobby = false;
    this.expectingLobby = false;
    this.expectingSpectate = false;
    const wasRoomSpectating = this.roomSpectating;
    this.roomSpectating = false;
    this.preferredSpectateTargetId = null;
    this.lobbyPlayers = [];
    this.onlineFinishPending = false;
    this.stopSpectate();
    this.clearBattleCubes();
    this.net.disconnect();
    this.clearRemotes();
    this.disposeGhost();
    this.el.netStatus.classList.add("hidden");
    this.pauseTotal = 0;
    this.pauseBegan = 0;
    this.clearCountdown();
    this.clearExplode(true);
    this.clearOnlineWreck();
    this.hideAnimalHit();
    this.resetWallHits();
    this.resetMapVote();
    this.audio.mute();
    this.audio.stopRaceAudio();
    this.input.clearDriveKeys();
    this.el.pause.classList.add("hidden");
    this.el.finish.classList.add("hidden");
    this.el.pauseBtn.classList.add("hidden");
    this.el.wrongWay.classList.add("hidden");
    this.el.explodeFlash.classList.add("hidden");
    this.el.animalHit.classList.add("hidden");
    this.el.nameEntry.classList.add("hidden");
    this.el.leaderboard.classList.add("hidden");
    this.el.mapSelect.classList.add("hidden");
    this.el.garage.classList.add("hidden");
    this.el.multiplayer.classList.add("hidden");
    document.getElementById("dev-dash")?.classList.add("hidden");
    this.el.mpLobbyFeed.innerHTML = "";
    this.el.minimap.classList.add("hidden");
    this.el.rearview.classList.add("hidden");
    this.syncTouchControls();
    this.el.overlay.classList.remove("hidden");
    // Reset weather before rebuilding the menu track
    this.mpWeatherPreview = false;
    this.weather.setMode("dry");
    // Always show map one (Forest Loop) behind the home menu — thinned scenery
    this.setActiveTrack(DEFAULT_TRACK_ID, { menu: true });
    this.applyGarageToWorld();
    if (this.player) {
      this.player.reset(this.track.startPosition.clone(), this.track.startHeading);
      this.resetSticky(this.player);
      this.player.mesh.visible = true;
    }
    // Park AI off-screen cost on the menu (orbit + forest is enough GPU work)
    this.setAiVisible(false);
    this.weather.placeSun(this.track.startPosition, { snap: true });
    this.shadowNeedsWarmup = true;
    this.audio.playMenuMusic();
    this.syncMuteBtn();
    setVehicleHeadlights(this.player?.mesh, false);
    // Live watch Esc → back to the DEV dashboard feed.
    if (wasRoomSpectating) this.openDevDash();
  }

  private renderBoardList(entries: LeaderboardEntry[]) {
    if (!entries.length) {
      this.el.boardList.innerHTML = `<li class="empty">No times yet — be the first</li>`;
      return;
    }
    this.el.boardList.innerHTML = entries
      .map((e, i) => {
        const cls = i === 0 ? "top1" : i === 1 ? "top2" : i === 2 ? "top3" : "";
        const verified = e.pubkey
          ? `<span class="board-verified" title="Nostr-signed · ${shortNpub(e.pubkey)}">✓</span>`
          : "";
        return `<li class="${cls}"><span class="rank">${i + 1}</span><span class="name">${escapeHtml(e.name)}${verified}</span><span class="time">${formatBoardTime(e.timeMs)}</span></li>`;
      })
      .join("");
  }

  private async openLeaderboard() {
    this.el.mapSelect.classList.add("hidden");
    this.el.garage.classList.add("hidden");
    this.el.multiplayer.classList.add("hidden");
    document.getElementById("social-hub")?.classList.add("hidden");
    document.getElementById("dev-dash")?.classList.add("hidden");
    this.el.leaderboard.classList.remove("hidden");
    const boardEyebrow = document.getElementById("board-eyebrow");
    if (boardEyebrow) {
      boardEyebrow.textContent = `WORLDWIDE · ${new Date().getFullYear()}`;
    }
    // Last-played course if set, otherwise first map
    this.boardTrackId = this.trackId || DEFAULT_TRACK_ID;
    this.el.boardSource.textContent = "Loading…";
    this.el.boardList.innerHTML = "";
    this.renderBoardTrackPicker();
    await this.loadBoardForTrack(this.boardTrackId);
    this.syncMuteBtn();
  }

  /* ── Dev dashboard (tips wallet — dev account only) ─────────────── */

  /** True when the current session is the dev profile (server DEV_PUBKEY match). */
  private async devAccessAllowed(): Promise<boolean> {
    const session = getSession();
    if (!session) return false;
    if (!this.devPubkeyFetched) {
      this.devPubkeyFetched = true;
      this.devPubkey = await fetchDevPubkey();
    }
    // Server not configured yet? Any signed-in user counts — the dashboard
    // displays their pubkey so they can set DEV_PUBKEY with it.
    return this.devPubkey === null || session.pubkey === this.devPubkey;
  }

  /** Show the DEV home button only when signed in with the server's dev pubkey. */
  private async refreshDevAccess() {
    const btn = document.getElementById("dev-btn");
    if (!btn) return;
    const show = await this.devAccessAllowed();
    btn.classList.toggle("hidden", !show);
    // Dev garage extras follow the same gate (sign in/out while garage is open).
    this.syncGarageDevKinds(show);
  }

  /**
   * Bird is dev-profile-only. Hides its garage button and falls back to CAR
   * if a non-dev session somehow has it stored.
   */
  private syncGarageDevKinds(allowed: boolean) {
    document.getElementById("garage-kind-bird")?.classList.toggle("hidden", !allowed);
    if (!allowed && isDevGarageKind(this.garage.kind)) {
      this.garage.kind = "car";
    }
    if (!this.el.garage.classList.contains("hidden")) this.syncGarageUi();
  }

  private openDevDash() {
    this.el.mapSelect.classList.add("hidden");
    this.el.leaderboard.classList.add("hidden");
    this.el.garage.classList.add("hidden");
    this.el.multiplayer.classList.add("hidden");
    this.el.overlay.classList.add("hidden");
    document.getElementById("dev-dash")?.classList.remove("hidden");
    this.syncMuteBtn();
    // Paint empty-state immediately so ACTIVITY is never a blank hole while loading.
    this.renderDevActivity([]);
    void this.renderDevDash();
    this.startDevLiveFeed();
  }

  private closeDevDash() {
    this.stopDevLiveFeed();
    document.getElementById("dev-dash")?.classList.add("hidden");
    this.el.overlay.classList.remove("hidden");
    this.syncMuteBtn();
  }

  private startDevLiveFeed() {
    this.stopDevLiveFeed();
    void this.refreshDevLiveFeed();
    this.devLivePollTimer = setInterval(() => {
      if (document.getElementById("dev-dash")?.classList.contains("hidden")) {
        this.stopDevLiveFeed();
        return;
      }
      void this.refreshDevLiveFeed();
    }, 4_000);
  }

  private stopDevLiveFeed() {
    if (this.devLivePollTimer != null) {
      clearInterval(this.devLivePollTimer);
      this.devLivePollTimer = null;
    }
    this.devLivePollInFlight = false;
  }

  private async refreshDevLiveFeed() {
    if (this.devLivePollInFlight) return;
    this.devLivePollInFlight = true;
    try {
      const snap = await fetchPresence();
      this.renderDevLiveFeed(snap);
    } catch {
      const status = document.getElementById("dev-live-status");
      if (status) status.textContent = "Live feed unavailable";
    } finally {
      this.devLivePollInFlight = false;
    }
  }

  private renderDevLiveFeed(snap: PresenceSnapshot) {
    const status = document.getElementById("dev-live-status");
    const feed = document.getElementById("dev-live-feed");
    if (!feed) return;

    const online = snap.online ?? [];
    const rooms = snap.rooms ?? [];
    const racing = snap.racing ?? rooms.reduce((n, r) => n + (r.players || 0), 0);
    const tabs = snap.now;
    if (status && !this.expectingSpectate) {
      const bits = [
        `${tabs} tab${tabs === 1 ? "" : "s"}`,
        `${online.length} signed-in`,
        `${racing} in rooms`,
      ];
      status.textContent = `${bits.join(" · ")} · ${snap.source} · click a racer to watch live`;
    }

    feed.innerHTML = "";
    if (!online.length && !rooms.length) {
      const empty = document.createElement("p");
      empty.className = "dev-tip-empty";
      empty.textContent = "No players online right now.";
      feed.appendChild(empty);
      return;
    }

    // pubkey → room racer (preferred); name fallback only when unique
    type WatchTarget = { room: string; id: string; name: string };
    const watchByPubkey = new Map<string, WatchTarget>();
    const watchByName = new Map<string, WatchTarget | null>();
    for (const room of rooms) {
      for (const r of room.racers || []) {
        const target: WatchTarget = { room: room.room, id: r.id, name: r.name };
        if (r.pubkey) watchByPubkey.set(r.pubkey.toLowerCase(), target);
        const key = r.name.toLowerCase();
        watchByName.set(key, watchByName.has(key) ? null : target);
      }
    }

    if (rooms.length) {
      for (const room of rooms) {
        feed.appendChild(this.buildDevLiveRoomBlock(room));
      }
    } else {
      const hint = document.createElement("p");
      hint.className = "dev-tip-empty";
      hint.textContent =
        "No active multiplayer rooms — players must be in Multiplayer / Event Mode to watch.";
      feed.appendChild(hint);
    }

    if (online.length) {
      const mine = getSession()?.pubkey?.toLowerCase() || "";
      const block = document.createElement("div");
      block.className = "dev-live-block";
      const title = document.createElement("div");
      title.className = "dev-live-block-title";
      title.innerHTML = `<span><span class="dev-live-dot" aria-hidden="true"></span>SIGNED IN</span><span class="dev-live-phase">${online.length}</span>`;
      block.appendChild(title);
      const meta = document.createElement("p");
      meta.className = "dev-live-meta";
      meta.textContent = "Click a name that is IN ROOM to chase-cam their race";
      block.appendChild(meta);
      const list = document.createElement("ul");
      list.className = "dev-live-racers";
      for (const player of online) {
        const li = document.createElement("li");
        const name = document.createElement("span");
        name.className = "dev-live-name";
        const pk = (player.pubkey || "").toLowerCase();
        const raw = (player.name || "").trim();
        const placeholder = !raw || /^racer$/i.test(raw) || /^nostr racer$/i.test(raw);
        let label = placeholder && pk ? shortNpub(pk) : raw || (pk ? shortNpub(pk) : "RACER");
        if (pk && pk === mine) label = `${label} · YOU`;
        name.textContent = label;
        const side = document.createElement("span");
        side.className = "dev-live-kind";
        const watch =
          (pk && watchByPubkey.get(pk)) || watchByName.get((player.name || "").toLowerCase()) || null;
        if (watch) {
          side.textContent = "WATCH";
          li.classList.add("is-watchable");
          li.title = `Watch ${watch.name} live`;
          li.addEventListener("click", () => {
            void this.beginDevSpectate(watch.room, watch.id, watch.name);
          });
        } else {
          side.textContent = "ONLINE";
        }
        li.append(name, side);
        list.appendChild(li);
      }
      block.appendChild(list);
      feed.appendChild(block);
    }
  }

  private buildDevLiveRoomBlock(room: {
    room: string;
    players: number;
    phase: string;
    maxPlayers: number;
    trackId?: string;
    eventMode?: string;
    racers?: { id: string; name: string; kind: "car" | "bike"; pubkey?: string }[];
  }): HTMLDivElement {
    const block = document.createElement("div");
    block.className = "dev-live-block";
    const title = document.createElement("div");
    title.className = "dev-live-block-title";
    const left = document.createElement("span");
    const dot = document.createElement("span");
    dot.className = "dev-live-dot";
    dot.setAttribute("aria-hidden", "true");
    left.append(dot, document.createTextNode(room.room));
    const phaseEl = document.createElement("span");
    phaseEl.className = "dev-live-phase";
    phaseEl.textContent = (room.phase || "lobby").toUpperCase();
    title.append(left, phaseEl);
    block.appendChild(title);

    const meta = document.createElement("p");
    meta.className = "dev-live-meta";
    const trackName = room.trackId ? getTrackDef(room.trackId).name : "—";
    const mode = room.eventMode && room.eventMode !== "race" ? ` · ${room.eventMode}` : "";
    meta.textContent = `${room.players}/${room.maxPlayers} · ${trackName}${mode} · click name to watch`;
    block.appendChild(meta);

    const list = document.createElement("ul");
    list.className = "dev-live-racers";
    const racers: { id: string; name: string; kind: "car" | "bike"; pubkey?: string }[] =
      room.racers?.length
        ? room.racers
        : Array.from({ length: room.players }, (_, i) => ({
            id: String(i),
            name: `Player ${i + 1}`,
            kind: "car" as const,
          }));
    for (const racer of racers) {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "dev-live-name";
      const raw = (racer.name || "").trim();
      const placeholder = !raw || /^racer$/i.test(raw) || /^nostr racer$/i.test(raw);
      const pk = racer.pubkey;
      const label = placeholder && pk ? shortNpub(pk) : raw || (pk ? shortNpub(pk) : "RACER");
      name.textContent = label;
      const kind = document.createElement("span");
      kind.className = "dev-live-kind";
      kind.textContent = "WATCH";
      li.append(name, kind);
      li.classList.add("is-watchable");
      li.title = `Watch ${label} live`;
      li.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        void this.beginDevSpectate(room.room, racer.id, label);
      });
      list.appendChild(li);
    }
    block.appendChild(list);
    return block;
  }

  /** DEV live feed → attach as spectator and chase-cam the chosen racer. */
  private async beginDevSpectate(roomName: string, targetId: string, targetName: string) {
    const liveStatus = document.getElementById("dev-live-status");
    const setLive = (text: string) => {
      if (liveStatus) liveStatus.textContent = text;
      this.setNetStatus(text, /fail|error|not |Could|Sign/i.test(text) ? "bad" : "ok");
    };

    const session = getSession();
    if (!session) {
      setLive("Sign in with the DEV account to watch");
      return;
    }
    if (!(await this.devAccessAllowed())) {
      setLive("DEV account required to watch live");
      return;
    }
    let event: unknown;
    try {
      event = await signDevAuth(session.signer);
    } catch (err) {
      setLive(`Could not sign watch auth — ${err instanceof Error ? err.message : err}`);
      return;
    }

    this.expectingLobby = false;
    this.expectingSpectate = true;
    this.roomSpectating = false;
    this.preferredSpectateTargetId = targetId || null;
    this.online = false;
    this.inLobby = false;
    this.net.disconnect();
    setLive(`Connecting to watch ${targetName} in ${roomName}…`);
    this.net.spectateRoom({
      room: roomName,
      targetId,
      event,
    });
  }

  private async renderDevDash() {
    const status = document.getElementById("dev-status");
    const session = getSession();
    if (!session) {
      if (status) status.textContent = "Sign in with your dev account";
      this.renderDevActivity([], "Sign in with the DEV account to load activity.");
      return;
    }
    if (status) status.textContent = "Loading…";
    try {
      const [summary, feedback] = await Promise.all([
        fetchDevTips(session.signer),
        fetchDevFeedback(session.signer),
      ]);
      this.renderDevSummary(summary);
      this.renderDevFeedback(feedback);
    } catch (err) {
      const msg =
        err instanceof Error && /not configured/.test(err.message)
          ? `Server has no DEV_PUBKEY yet — set it to your pubkey: ${session.pubkey}`
          : `Could not load tips — ${err instanceof Error ? err.message : err}`;
      if (status) status.textContent = msg;
      // Still fill ACTIVITY so a failed auth/fetch is visible, not an empty section.
      this.renderDevActivity([], msg);
    }
  }

  /** Feedback inbox: unread rows with READ (dismiss) + DELETE; read ones hidden unless toggled. */
  private renderDevFeedback(messages: DevFeedbackMessage[]) {
    const list = document.getElementById("dev-feedback-list");
    const toggle = document.getElementById("dev-feedback-toggle") as HTMLButtonElement | null;
    if (!list) return;
    list.innerHTML = "";
    const unread = messages.filter((m) => !m.read);
    const read = messages.filter((m) => m.read);
    const shown = this.devShowReadFeedback ? messages : unread;

    if (shown.length === 0) {
      const li = document.createElement("li");
      li.className = "dev-tip-empty";
      li.textContent = this.devShowReadFeedback
        ? "No feedback yet — player messages land here."
        : "Inbox zero — nothing unread.";
      list.appendChild(li);
    }
    for (const msg of shown) {
      const li = document.createElement("li");
      li.className = `dev-tip dev-feedback${msg.read ? " is-read" : ""}`;
      const when = new Date(msg.createdAt).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      const info = document.createElement("span");
      info.className = "dev-tip-info dev-feedback-info";
      const meta = document.createElement("span");
      meta.className = "dev-feedback-meta";
      meta.textContent = `${when}${msg.name ? ` · ${msg.name}` : ""}`;
      const text = document.createElement("span");
      text.className = "dev-feedback-text";
      text.textContent = msg.text;
      info.append(meta, text);
      li.appendChild(info);

      const side = document.createElement("span");
      side.className = "dev-tip-side";
      if (!msg.read) {
        const readBtn = document.createElement("button");
        readBtn.type = "button";
        readBtn.className = "dev-tip-copy";
        readBtn.textContent = "READ";
        readBtn.title = "Dismiss — hides this message";
        readBtn.onclick = () => void this.devFeedbackAction("read", msg.id);
        side.appendChild(readBtn);
      }
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "dev-tip-mark dev-feedback-delete";
      delBtn.textContent = "✕";
      delBtn.title = "Delete permanently";
      delBtn.onclick = () => void this.devFeedbackAction("delete", msg.id);
      side.appendChild(delBtn);
      li.appendChild(side);
      list.appendChild(li);
    }

    if (toggle) {
      toggle.classList.toggle("hidden", read.length === 0);
      toggle.textContent = this.devShowReadFeedback
        ? `Hide read (${read.length})`
        : `Show read (${read.length})`;
      toggle.onclick = () => {
        this.devShowReadFeedback = !this.devShowReadFeedback;
        void this.refreshDevFeedback();
      };
    }
  }

  private async refreshDevFeedback() {
    const session = getSession();
    if (!session) return;
    try {
      this.renderDevFeedback(await fetchDevFeedback(session.signer));
    } catch {
      /* keep the current list on transient errors */
    }
  }

  /** READ (dismiss) or DELETE a feedback message, then refresh the inbox. */
  private async devFeedbackAction(action: "read" | "delete", id: string) {
    const session = getSession();
    if (!session) return;
    try {
      const messages =
        action === "read"
          ? await markDevFeedbackRead(session.signer, id)
          : await deleteDevFeedback(session.signer, id);
      this.renderDevFeedback(messages);
    } catch (err) {
      const status = document.getElementById("dev-status");
      if (status) status.textContent = `Could not update — ${err instanceof Error ? err.message : err}`;
    }
  }

  private renderDevSummary(summary: DevTipsSummary) {
    const status = document.getElementById("dev-status");
    if (status) status.textContent = `${summary.mint.replace(/^https?:\/\//, "")} · signed in as dev`;
    document.getElementById("dev-wallet")?.classList.remove("hidden");
    const set = (id: string, v: number) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(v);
    };
    const walletSats = summary.walletSats ?? summary.pendingSats;
    set("dev-pending-sats", walletSats);
    set("dev-earned-sats", summary.earnedSats);
    set("dev-count", summary.count);
    set("dev-claimed-sats", summary.withdrawnSats ?? summary.claimedSats);

    this.renderDevEvents(summary.events || []);
    this.renderDevActivity(summary.activity || []);
    const tipAudit = document.getElementById("dev-tip-audit");
    if (tipAudit) tipAudit.textContent = this.formatWalletAudit(summary.custody?.tip, null);

    const rescueEvent = (summary.events || []).find((e) => e.rescueToken);
    const rescue = rescueEvent?.rescueToken || summary.custody?.tip?.rescueToken || "";
    const orphanMint = rescueEvent?.orphaned
      ? rescueEvent.mintUrl
      : summary.custody?.tip?.orphaned
        ? summary.custody.tip.mintUrl
        : "";
    const orphanBox = document.getElementById("dev-orphan-box");
    const orphanInput = document.getElementById("dev-orphan-token") as HTMLInputElement | null;
    const orphanHint = document.getElementById("dev-orphan-hint");
    if (rescue) {
      orphanBox?.classList.remove("hidden");
      if (orphanInput) orphanInput.value = rescue;
      if (orphanHint) {
        orphanHint.textContent = `Unspent proofs on disk from ${orphanMint.replace(/^https?:\/\//, "")} — add that mint in cashu.me, then paste once.`;
      }
    } else {
      orphanBox?.classList.add("hidden");
      if (orphanInput) orphanInput.value = "";
    }

    const pending = summary.pendingWithdraw;
    const withdrawBox = document.getElementById("dev-withdraw-box");
    const tokenInput = document.getElementById("dev-withdraw-token") as HTMLInputElement | null;
    if (pending?.token) {
      withdrawBox?.classList.remove("hidden");
      if (tokenInput) tokenInput.value = pending.token;
    } else {
      withdrawBox?.classList.add("hidden");
      if (tokenInput) tokenInput.value = "";
    }

    const list = document.getElementById("dev-tips-list");
    if (list) {
      list.innerHTML = "";
      const visibleTips = summary.tips.filter((tip) => !tip.claimed);
      if (visibleTips.length === 0) {
        const li = document.createElement("li");
        li.className = "dev-tip-empty";
        li.textContent = summary.tips.some((t) => t.claimed)
          ? "Claimed tips have left this wallet."
          : "No tips yet — they land in this wallet when winners share the pot.";
        list.appendChild(li);
      }
      for (const tip of visibleTips) {
        const li = document.createElement("li");
        li.className = "dev-tip";
        const when = new Date(tip.at).toLocaleString("en-US", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
        const info = document.createElement("span");
        info.className = "dev-tip-info";
        info.textContent = `${when} · ${tip.room || "event"} · pot ${tip.potSats} → `;
        const amount = document.createElement("strong");
        amount.textContent = `${tip.tipSats} sats`;
        info.appendChild(amount);
        li.appendChild(info);

        const side = document.createElement("span");
        side.className = "dev-tip-side";
        const failed = !tip.mock && !tip.collected && tip.tipSats > 0;
        const claimed = tip.claimed === true;
        const badge = document.createElement("span");
        badge.className = `dev-tip-badge ${
          tip.mock ? "is-mock" : claimed ? "is-claimed" : tip.collected ? "is-collected" : failed ? "is-failed" : "is-pending"
        }`;
        badge.textContent = tip.mock ? "TEST" : claimed ? "CLAIMED" : tip.collected ? "IN WALLET" : failed ? "FAILED" : "PENDING";
        if (failed) badge.title = "Tip never reached the tip wallet — retry to collect it";
        else if (claimed) badge.title = "Withdrawn — this tip has left the server wallet";
        else if (tip.collected) badge.title = "Still in the tip wallet — withdraw to cashu.me";
        side.appendChild(badge);
        if (failed) {
          const retryBtn = document.createElement("button");
          retryBtn.type = "button";
          retryBtn.className = "dev-tip-copy";
          retryBtn.textContent = "RETRY";
          retryBtn.title = "Collect this tip into the tip wallet";
          retryBtn.onclick = () => void this.retryTip(tip.at);
          side.appendChild(retryBtn);
        }
        li.appendChild(side);
        list.appendChild(li);
      }
    }
    const canWithdraw = walletSats > 0 && !pending?.token;
    document.getElementById("dev-withdraw-btn")?.classList.toggle("hidden", !canWithdraw);
    document.getElementById("dev-claim-all")?.classList.toggle("hidden", !pending?.token);
  }

  private renderDevEvents(events: DevEventRow[]) {
    const empty = document.getElementById("dev-events-empty");
    const wrap = document.getElementById("dev-event-table-wrap");
    const body = document.getElementById("dev-event-rows");
    if (!body) return;
    body.replaceChildren();
    empty?.classList.toggle("hidden", events.length > 0);
    wrap?.classList.toggle("hidden", events.length === 0);
    for (const event of events) {
      const row = document.createElement("tr");
      row.className = "dev-event-row";
      if (event.leftover) row.classList.add("is-leftover");
      if (event.error) row.classList.add("is-error");

      const nameCell = document.createElement("td");
      nameCell.className = "dev-event-name";
      const name = document.createElement("strong");
      name.textContent = event.name || "event";
      nameCell.appendChild(name);
      if (event.potId && event.potId !== "legacy") {
        const id = document.createElement("span");
        id.className = "dev-event-id";
        id.textContent = event.potId.slice(0, 8);
        id.title = event.potId;
        nameCell.appendChild(id);
      }
      row.appendChild(nameCell);

      const statusCell = document.createElement("td");
      const status = [
        event.live ? event.phase : "offline",
        event.potClaimed ? "claimed" : "",
        event.orphaned ? "other mint" : "",
      ]
        .filter(Boolean)
        .join(" · ");
      statusCell.textContent = status;
      row.appendChild(statusCell);

      const paidCell = document.createElement("td");
      paidCell.textContent = event.live ? `${event.paid}/${event.players}` : "—";
      row.appendChild(paidCell);

      const accountedCell = document.createElement("td");
      accountedCell.textContent = event.live ? String(event.potSats) : String(event.localSats);
      row.appendChild(accountedCell);

      const unspentCell = document.createElement("td");
      const mintBits = [
        String(event.unspentSats),
        event.spentSats ? `${event.spentSats} spent` : "",
        event.pendingSats ? `${event.pendingSats} pending` : "",
        event.error || "",
      ].filter(Boolean);
      unspentCell.textContent = mintBits.join(" · ");
      row.appendChild(unspentCell);
      body.appendChild(row);

      const logRow = document.createElement("tr");
      logRow.className = "dev-event-log-row";
      const logCell = document.createElement("td");
      logCell.colSpan = 5;
      const details = document.createElement("details");
      details.className = "dev-event-logs";
      const summary = document.createElement("summary");
      const logs = event.logs || [];
      const last = logs[logs.length - 1];
      summary.textContent = last
        ? `${logs.length} log${logs.length === 1 ? "" : "s"} · ${last.msg}`
        : "no log yet";
      details.appendChild(summary);
      if (logs.length) {
        const list = document.createElement("ol");
        for (const entry of logs) {
          const li = document.createElement("li");
          li.className = `dev-event-log is-${entry.level}`;
          const when = entry.at
            ? new Date(entry.at).toLocaleString("en-US", {
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })
            : "";
          li.textContent = when ? `${when} · ${entry.msg}` : entry.msg;
          list.appendChild(li);
        }
        details.appendChild(list);
      }
      logCell.appendChild(details);
      logRow.appendChild(logCell);
      body.appendChild(logRow);
    }
  }

  /**
   * Ensure the ACTIVITY list exists even when a stale build's HTML omitted it
   * (tips/events still rendered; activity silently no-op'd before).
   */
  private ensureDevActivityList(): HTMLOListElement | null {
    let list = document.getElementById("dev-activity-list") as HTMLOListElement | null;
    if (list) return list;
    const panel = document.querySelector("#dev-dash .dev-panel");
    if (!panel) return null;
    const title = document.createElement("p");
    title.className = "eyebrow dev-section-title";
    title.textContent = "ACTIVITY";
    list = document.createElement("ol");
    list.id = "dev-activity-list";
    list.className = "dev-tips-list dev-activity-list";
    list.setAttribute("aria-label", "Game and payment log");
    const wallet = document.getElementById("dev-wallet");
    const events = document.getElementById("dev-events-box");
    const anchor = wallet || events?.nextSibling || null;
    if (anchor) {
      panel.insertBefore(title, anchor);
      panel.insertBefore(list, anchor);
    } else {
      panel.append(title, list);
    }
    return list;
  }

  private renderDevActivity(rows: DevActivityEntry[], emptyMessage?: string) {
    const list = this.ensureDevActivityList();
    if (!list) return;
    list.replaceChildren();
    if (rows.length === 0) {
      const li = document.createElement("li");
      li.className = "dev-tip-empty";
      li.textContent = emptyMessage || "No activity yet — games and payments land here.";
      list.appendChild(li);
      return;
    }
    for (const row of rows) {
      const li = document.createElement("li");
      const isError = row.level === "error" || row.ok === false;
      const isWarn = !isError && row.level === "warn";
      li.className = `dev-tip dev-activity is-${row.type}`;
      if (isWarn) li.classList.add("is-warn");
      if (isError) li.classList.add("is-error");

      const when = row.at
        ? new Date(row.at).toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          })
        : "";
      const badge = document.createElement("span");
      if (isError) {
        badge.className = "dev-activity-badge is-error";
        badge.textContent = "ERR";
      } else if (isWarn) {
        badge.className = "dev-activity-badge is-warn";
        badge.textContent = "WARN";
      } else {
        badge.className = `dev-activity-badge is-${row.type}`;
        badge.textContent = row.type === "payment" ? "PAY" : "GAME";
      }

      const info = document.createElement("span");
      info.className = "dev-tip-info";
      const bits = [when, row.room, row.detail].filter(Boolean);
      info.textContent = bits.join(" · ");
      li.append(badge, info);
      list.appendChild(li);
    }
  }

  private formatWalletAudit(audit: DevWalletAudit | null | undefined, extraError: string | null | undefined) {
    if (extraError && !audit) return extraError;
    if (!audit || (!audit.file && !audit.proofs && !audit.localSats)) {
      return "empty on this server · mint has nothing for us";
    }
    const bits = [
      `${audit.unspentSats} unspent at mint`,
      audit.spentSats ? `${audit.spentSats} spent` : "",
      audit.pendingSats ? `${audit.pendingSats} pending` : "",
      audit.error ? audit.error : "",
    ].filter(Boolean);
    return bits.join(" · ") || "checked mint";
  }

  private copyDevOrphanToken() {
    const input = document.getElementById("dev-orphan-token") as HTMLInputElement | null;
    const btn = document.getElementById("dev-orphan-copy");
    const token = input?.value.trim() ?? "";
    if (!token || !btn) return;
    void navigator.clipboard
      .writeText(token)
      .then(() => {
        btn.textContent = "COPIED ✓";
        setTimeout(() => (btn.textContent = "COPY RESCUE TOKEN"), 1500);
      })
      .catch(() => input?.select());
  }

  /** Export the tip wallet as a cashuA token to paste into cashu.me. */
  private async withdrawDevWallet() {
    const session = getSession();
    if (!session) return;
    const status = document.getElementById("dev-status");
    if (status) status.textContent = "Withdrawing…";
    try {
      const summary = await withdrawDevTips(session.signer);
      this.renderDevSummary(summary);
    } catch (err) {
      if (status) status.textContent = `Could not withdraw — ${err instanceof Error ? err.message : err}`;
    }
  }

  private copyDevWithdrawToken() {
    const input = document.getElementById("dev-withdraw-token") as HTMLInputElement | null;
    const btn = document.getElementById("dev-withdraw-copy");
    const token = input?.value.trim() ?? "";
    if (!token || !btn) return;
    void navigator.clipboard
      .writeText(token)
      .then(() => {
        btn.textContent = "COPIED ✓";
        setTimeout(() => (btn.textContent = "COPY TOKEN"), 1500);
      })
      .catch(() => input?.select());
  }

  /** Mark the pending withdraw as copied, then refresh. */
  private async claimDevTip(_claimAt?: number) {
    const session = getSession();
    if (!session) return;
    const status = document.getElementById("dev-status");
    if (status) status.textContent = "Updating…";
    try {
      const summary = await markTipsClaimed(session.signer);
      this.renderDevSummary(summary);
    } catch (err) {
      if (status) status.textContent = `Could not update — ${err instanceof Error ? err.message : err}`;
    }
  }

  /** Retry a failed tip collect — the server swaps it into the tip wallet. */
  private async retryTip(retryAt: number) {
    const session = getSession();
    if (!session) return;
    const status = document.getElementById("dev-status");
    if (status) status.textContent = "Collecting tip…";
    try {
      const summary = await retryDevTip(session.signer, retryAt);
      this.renderDevSummary(summary);
    } catch (err) {
      if (status) status.textContent = `Retry failed — ${err instanceof Error ? err.message : err}`;
    }
  }

  private renderBoardTrackPicker() {
    this.renderMapGrid(this.el.boardTrackGrid, this.boardTrackId, (trackId) => {
      if (trackId === this.boardTrackId) return;
      this.boardTrackId = trackId;
      this.renderBoardTrackPicker();
      void this.loadBoardForTrack(trackId);
    });
  }

  private async loadBoardForTrack(trackId: string) {
    const gen = ++this.boardLoadGen;
    this.el.boardSource.textContent = "Loading…";
    const { entries, source } = await fetchLeaderboard(trackId);
    if (gen !== this.boardLoadGen || trackId !== this.boardTrackId) return;
    this.el.boardSource.textContent = boardSourceLabel(source);
    this.renderBoardList(entries);
  }

  private async saveDriverScore() {
    const session = getSession();
    if (!session) return; // verified-only board — the save row is hidden when signed out
    if (this.scoreSaveInFlight) return;
    if (!this.el.driverName.value.trim()) {
      this.el.driverName.focus();
      return;
    }
    const name = sanitizeDriverName(this.el.driverName.value);
    this.el.driverName.value = name;
    const btn = document.getElementById("submit-score-btn") as HTMLButtonElement;
    this.scoreSaveInFlight = true;
    btn.disabled = true;
    try {
      const { entries, source } = await submitScore(
        name,
        this.pendingFinishMs,
        this.bestLap,
        this.trackId,
        session.signer,
      );
      saveLocalDriverName(name);
      this.el.nameEntry.classList.add("hidden");
      this.boardTrackId = this.trackId;
      this.el.leaderboard.classList.remove("hidden");
      this.renderBoardTrackPicker();
      this.el.boardSource.textContent = boardSourceLabel(source, true);
      this.renderBoardList(entries);
    } finally {
      this.scoreSaveInFlight = false;
      btn.disabled = false;
    }
  }

  private onNetWelcome(info: WelcomeInfo) {
    // DEV live spectate — skip lobby UI, wait for start (or race already underway).
    if (info.spectator) {
      if (!this.expectingSpectate) {
        this.net.disconnect();
        return;
      }
      this.expectingSpectate = false;
      this.online = true;
      this.inLobby = false;
      this.roomSpectating = true;
      this.lobbyPlayers = [...info.players];
      if (info.spectateTargetId) this.preferredSpectateTargetId = info.spectateTargetId;
      const kind: VehicleKind = info.kind === "bike" || info.you.kind === "bike" ? "bike" : "car";
      this.garage = { ...loadGarage(), kind };
      this.net.kind = kind;
      this.net.weather = normalizeWeatherMode(info.weather);
      if (info.raceMode) this.net.raceMode = info.raceMode;
      this.stopDevLiveFeed();
      document.getElementById("dev-dash")?.classList.add("hidden");
      this.el.overlay.classList.add("hidden");
      this.el.multiplayer.classList.add("hidden");
      this.el.netStatus.classList.remove("hidden");
      this.setNetStatus(
        info.phase === "lobby" ? `Waiting for race · ${info.room}` : `Watching · ${info.room}`,
        "ok",
      );
      this.syncMuteBtn();
      return;
    }

    // User hit Back/Leave before the server replied — drop the late welcome.
    if (!this.expectingLobby) {
      this.net.disconnect();
      return;
    }
    this.expectingLobby = false;
    this.online = true;
    this.inLobby = true;
    this.lobbyPlayers = [...info.players];
    // Room kind is host-locked — personal garage paint/name still apply.
    const kind: VehicleKind = info.kind === "bike" || info.you.kind === "bike" ? "bike" : "car";
    this.garage = {
      ...loadGarage(),
      kind,
      primary: info.you.color || this.garage.primary,
      accent: info.you.accent ?? this.garage.accent,
    };
    this.net.kind = kind;
    this.net.weather = normalizeWeatherMode(info.weather);
    if (info.raceMode) this.net.raceMode = info.raceMode;
    if (info.raceMode === "battle" || info.raceMode === "race") {
      this.eventGameMode = info.raceMode;
    }
    this.setNetStatus(`Lobby · ${info.room}`, "ok");
    this.el.overlay.classList.add("hidden");
    this.el.mpLobbyFeed.innerHTML = "";
    this.showMpView("lobby");
    this.el.multiplayer.classList.remove("hidden");
    this.renderLobby();
    this.pushLobbyNotice(`Welcome to ${info.room}`);
    this.syncMuteBtn();
  }

  /** Host pressed Start Race (or we received the shared start). */
  private beginOnlineRace(
    trackId: string,
    kindHint?: VehicleKind,
    weatherHint?: WeatherMode,
    battleCubes?: BattleCubeWire[],
  ) {
    if (!this.online) return;
    this.inLobby = false;
    this.el.multiplayer.classList.add("hidden");
    this.el.overlay.classList.add("hidden");

    const kind: VehicleKind =
      kindHint === "bike" || this.net.kind === "bike" || this.garage.kind === "bike" ? "bike" : "car";
    this.garage = { ...this.garage, kind };
    this.net.kind = kind;
    // Prefer start packet → stored room weather → host create-room choice.
    const weather = applyWireWeather(
      weatherHint,
      applyWireWeather(this.net.weather, this.mpCreateWeather),
    );
    this.disposeVehicleMesh(this.player);
    const mesh = createVehicle(kind, this.garage.primary, 7, this.garage.accent, {
      headlights: true,
    });
    this.scene.add(mesh);
    this.player = new Vehicle(mesh, this.track.startPosition.clone(), this.track.startHeading, true);
    this.setAiVisible(false);
    this.clearRemotes();
    for (const p of this.lobbyPlayers) {
      // Spectators have no local racer — spawn every room player as a remote.
      if (!this.roomSpectating && p.id === this.net.id) continue;
      // Force remotes onto the host-chosen class (personal colors preserved).
      this.spawnRemote({ ...p, kind });
    }
    this.setNetStatus(
      this.roomSpectating ? `Watching · ${this.net.room}` : `Racing · ${this.net.room}`,
      "ok",
    );
    this.startRace({
      trackId: trackId || this.net.trackId || this.trackId,
      weather,
    });
    this.setupBattleCubes(battleCubes);
    if (this.roomSpectating) {
      this.player.mesh.visible = false;
      this.preferredSpectateTargetId =
        this.preferredSpectateTargetId || this.net.spectateTargetId || null;
      this.spectateTargetId = this.preferredSpectateTargetId;
      this.enterSpectate();
    }
  }

  private onNetState(players: PlayerPose[], at = performance.now()) {
    if (this.gridHeld) return;
    const seen = this.seenRemoteIds;
    seen.clear();
    const roomKind: VehicleKind = this.net.kind === "bike" ? "bike" : "car";
    for (const p of players) {
      if (p.id === this.net.id) continue;
      seen.add(p.id);
      p.kind = roomKind;
      if (p.wrecked) this.wreckedIds.add(p.id);
      if (this.net.peerPoseFresh(p.id)) {
        if (p.wrecked) this.remotes.get(p.id)?.setOnFire();
        continue;
      }
      const remote = this.remotes.get(p.id);
      if (remote) remote.push(p, at);
      else {
        this.spawnRemote(p);
        this.remotes.get(p.id)?.push(p, at);
      }
      if (p.wrecked) this.remotes.get(p.id)?.setOnFire();
    }
    for (const id of this.remotes.keys()) {
      if (!seen.has(id)) this.removeRemote(id);
    }
  }

  /** One remote car from the direct channel. Other cars stay where they are. */
  private onNetPeerPose(p: PlayerPose, at: number) {
    if (this.gridHeld) return;
    if (p.id === this.net.id) return;
    p.kind = this.net.kind === "bike" ? "bike" : "car";
    const remote = this.remotes.get(p.id);
    if (remote) remote.push(p, at);
    else {
      this.spawnRemote(p);
      this.remotes.get(p.id)?.push(p, at);
    }
  }

  private spawnRemote(pose: PlayerPose) {
    if (pose.id === this.net.id || this.remotes.has(pose.id)) return;
    const remote = new RemotePlayer(pose, this.scene, this.labelRoot);
    // Local-only beams: remotes keep emissive lenses, never SpotLights.
    stripVehicleSpotLights(remote.mesh);
    this.remotes.set(pose.id, remote);
    if (this.wreckedIds.has(pose.id)) remote.setOnFire();
  }

  private removeRemote(id: string) {
    const r = this.remotes.get(id);
    if (!r) return;
    this.resetSticky(r);
    r.dispose(this.scene);
    this.remotes.delete(id);
    if (this.spectating && this.spectateTargetId === id) {
      if (!this.cycleSpectateTarget(1)) this.exitSpectate();
    }
  }

  private clearRemotes() {
    for (const remote of this.remotes.values()) {
      this.resetSticky(remote);
      remote.dispose(this.scene);
    }
    this.remotes.clear();
    if (this.spectating) this.stopSpectate();
  }

  private disposeGhost() {
    this.ghostPlayer?.dispose();
    this.ghostPlayer = null;
    this.ghostRecorder.reset();
  }

  /** Ghost is Solo Race only — not Test Drive, practice, Start Race, multiplayer, or events. */
  private ghostAllowed(): boolean {
    if (!this.ghostEnabled || this.online || this.roomSpectating) return false;
    // Solo Race is solo without practice. Test Drift sets both; Test Drive is practice only.
    return this.solo && !this.practice;
  }

  /** Spawn a see-through copy of the player's best full race on this track+vehicle. */
  private spawnGhostFromBest() {
    this.ghostPlayer?.dispose();
    this.ghostPlayer = null;
    if (!this.ghostAllowed()) return;
    const kind = toGhostKind(this.player?.mesh.userData.kind ?? this.garage.kind);
    if (!kind) return;
    const rec = loadGhostRecording(this.trackId, kind);
    if (!rec) return;
    this.ghostPlayer = new GhostPlayer(
      this.scene,
      kind,
      this.garage.primary,
      this.garage.accent,
      rec,
      this.track.path,
    );
    this.ghostPlayer.setVisible(true);
  }

  /** Settings → RESET — wipe every stored best-race ghost. */
  clearGhostRecords() {
    clearAllGhostRecordings();
    this.disposeGhost();
    this.notify("Ghost times cleared");
  }

  private sampleGhostPose() {
    if (!this.ghostAllowed()) return;
    if (!this.player || this.gridHeld || this.finished || this.exploding) return;
    if (this.onlineWrecked || this.godMode) return;
    const kind = toGhostKind(this.player.mesh.userData.kind);
    if (!kind) return;
    const elapsed = this.raceNow() - this.raceStart;
    if (elapsed < 0) return;
    const p = this.player.state.position;
    // Visual yaw includes the drift slip the player sees. Physics heading alone
    // points through the corner while the body is still sideways.
    this.ghostRecorder.push(
      elapsed,
      p.x,
      p.z,
      this.player.mesh.rotation.y,
      this.player.mesh.rotation.z,
    );
  }

  /** Persist this race trail when it beats the stored best full-race time. */
  private commitGhostIfBest(timeMs: number) {
    if (!this.ghostAllowed() || this.godMode) return;
    const kind = toGhostKind(this.player?.mesh.userData.kind ?? this.garage.kind);
    if (!kind) return;
    const samples = this.ghostRecorder.snapshot();
    if (samples.length < 2) return;
    maybeSaveBestGhost({
      trackId: this.trackId,
      kind,
      timeMs,
      samples,
    });
  }

  private setAiVisible(visible: boolean) {
    for (const r of this.rivals) {
      r.vehicle.mesh.visible = visible;
    }
  }

  private setNetStatus(text: string, kind: "ok" | "warn" | "bad" = "ok") {
    let suffix = "";
    if (this.net.latency > 0) {
      suffix = ` · ${Math.round(this.net.latency)}ms`;
      let jitter = 0;
      for (const r of this.remotes.values()) jitter = Math.max(jitter, r.jitter);
      if (jitter >= 1) suffix += ` · ±${Math.round(jitter)}ms`;
    }
    this.el.netStatus.textContent = text + suffix;
    this.el.netStatus.classList.remove("hidden", "warn", "bad");
    if (kind === "warn") this.el.netStatus.classList.add("warn");
    if (kind === "bad") this.el.netStatus.classList.add("bad");
  }

  private buildWorld() {
    this.scene.add(this.track.group);
    const hemi = new THREE.HemisphereLight(0xffffff, 0x4a6040, 0.9);
    const ambient = new THREE.AmbientLight(0xffffff, 0.4);
    const sun = new THREE.DirectionalLight(0xfff5e6, 1.85);
    sun.position.set(40, 80, 20);
    sun.castShadow = this.perf.shadows;
    // Higher res + soft radius → smudged oval shadow, not little darkness cubes.
    // Size/filter follow internal quality tier (weak GPUs start lower).
    sun.shadow.mapSize.set(this.perf.shadowMapSize, this.perf.shadowMapSize);
    sun.shadow.radius = this.perf.softShadows ? 4.5 : 1;
    sun.shadow.bias = -0.00015;
    sun.shadow.normalBias = 0.035;
    // Ortho frustum follows the player in world space (weather.placeSun).
    // Slightly roomy so fast motion stays covered without aggressive recenters.
    const fr = this.perf.shadowFrustum;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 220;
    sun.shadow.camera.left = -fr;
    sun.shadow.camera.right = fr;
    sun.shadow.camera.top = fr;
    sun.shadow.camera.bottom = -fr;
    sun.shadow.camera.updateProjectionMatrix();
    this.sunLight = sun;
    this.scene.add(hemi);
    this.scene.add(ambient);
    this.scene.add(sun);
    this.scene.add(sun.target);
    this.weather = new WeatherController(this.renderer, this.scene, { hemi, ambient, sun });
    this.weather.setTrackRoot(this.track.group);
    this.weather.setMode("dry");
    this.applyPerfSettings(this.qualityTier, { force: true });
  }

  /**
   * Apply Settings panel choices. Graphics map to render tiers; effects control
   * explosions/smoke; sound scales the master bus. Never auto-overrides these.
   */
  applyGameSettings(settings: GameSettings) {
    this.effectsLevel = settings.effects;
    this.ghostEnabled = settings.ghost;
    this.audio.setMasterVolume(soundGain(settings.sound));
    const tier = isSoftwareLikeGpu() ? "low" : graphicsToTier(settings.graphics);
    this.applyPerfSettings(tier, { force: true });
    this.ghostPlayer?.setVisible(this.ghostAllowed());
    // Mid-race toggle ON with no ghost yet — spawn from stored best if any.
    if (this.ghostAllowed() && !this.ghostPlayer && this.running && !this.gridHeld) {
      this.spawnGhostFromBest();
    }
  }

  /**
   * Apply internal GPU dials — shadow map size/filter, night light budget, draw distance.
   * Does not change gameplay or palette; only work the GPU does per frame.
   */
  private applyPerfSettings(tier: PerfTier, opts?: { force?: boolean }) {
    if (!opts?.force && tier === this.qualityTier) return;
    this.qualityTier = tier;
    this.perf = settingsForTier(tier);
    this.perfThrottle = tier !== "high" || this.effectsLevel === "low";

    this.renderer.shadowMap.enabled = this.perf.shadows;
    this.renderer.shadowMap.type = this.perf.softShadows
      ? THREE.PCFSoftShadowMap
      : THREE.BasicShadowMap;
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, this.perf.maxPixelRatio));

    const sun = this.sunLight;
    if (sun) {
      sun.castShadow = this.perf.shadows;
      const size = this.perf.shadowMapSize;
      if (sun.shadow.mapSize.x !== size || sun.shadow.mapSize.y !== size) {
        sun.shadow.map?.dispose();
        // Force rebuild at the new resolution on next shadow pass.
        (sun.shadow as { map: THREE.WebGLRenderTarget | null }).map = null;
        sun.shadow.mapSize.set(size, size);
      }
      sun.shadow.radius = this.perf.softShadows ? 4.5 : 1;
      const fr = this.perf.shadowFrustum;
      sun.shadow.camera.left = -fr;
      sun.shadow.camera.right = fr;
      sun.shadow.camera.top = fr;
      sun.shadow.camera.bottom = -fr;
      sun.shadow.camera.updateProjectionMatrix();
    }

    this.camera.far = this.perf.cameraFar;
    this.camera.updateProjectionMatrix();
    this.rearCamera.far = Math.min(400, this.perf.cameraFar);
    this.rearCamera.updateProjectionMatrix();

    this.weather?.setLightBudget({
      nightLampRange: this.perf.nightLampRange,
      maxNightLamps: this.perf.maxNightLamps,
      headlightBeams: this.perf.headlightBeams,
    });

    if (!this.perf.engineSmoke || this.effectsLevel === "low") this.clearEngineSmoke();
    this.shadowNeedsWarmup = true;
  }

  private spawnPose(t: number, offset: number) {
    // Wrap so negative t (behind SF) maps onto the closed path
    const tt = ((t % 1) + 1) % 1;
    const p = this.track.path.getPointAt(tt);
    const tan = this.track.path.getTangentAt(tt).normalize();
    const n = new THREE.Vector3(-tan.z, 0, tan.x);
    // Heading must match path tangent (race direction)
    const heading = Math.atan2(tan.x, tan.z);
    return {
      pos: p.clone().addScaledVector(n, offset),
      heading,
      tan,
    };
  }

  /** Stable order shared by every client — same grid for everyone. */
  private sortedOnlineIds(): string[] {
    const ids = this.lobbyPlayers.map((p) => p.id);
    if (this.net.id && !ids.includes(this.net.id)) ids.push(this.net.id);
    return [...new Set(ids)].sort();
  }

  private onlineGridSlot(index: number, total: number): { t: number; offset: number } {
    const cols = Math.min(Math.max(1, total), ONLINE_GRID_MAX_COLUMNS);
    const col = ((index % cols) + cols) % cols;
    const row = Math.floor(Math.max(0, index) / cols);
    const rowCount = Math.min(cols, Math.max(1, total - row * cols));
    const offset =
      rowCount === 1
        ? 0
        : -ONLINE_GRID_HALF_WIDTH + (col * ONLINE_GRID_HALF_WIDTH * 2) / (rowCount - 1);
    return {
      t: ONLINE_START_T - row * ONLINE_ROW_GAP_T,
      offset,
    };
  }

  /**
   * Place every racer on the start line in a neat grid (not smashed / not mid-track).
   * Call on race start and each countdown frame so late pose packets can't drag people away.
   */
  private snapOnlineStartingGrid() {
    if (!this.online || !this.player) return;
    const ids = this.sortedOnlineIds();
    const now = performance.now();

    const myIndex = ids.indexOf(this.net.id);
    if (myIndex >= 0) {
      const slot = this.onlineGridSlot(myIndex, ids.length);
      const { pos, heading } = this.spawnPose(slot.t, slot.offset);
      this.player.reset(pos, heading);
      this.player.state.speed = 0;
      this.player.state.steerAngle = 0;
      this.player.syncCollision();
      this.resetSticky(this.player);
      this.lastT = this.projectSticky(this.player, this.player.state.position).t;
    }

    for (const [id, remote] of this.remotes) {
      const idx = ids.indexOf(id);
      if (idx < 0) continue;
      const lobby = this.lobbyPlayers.find((p) => p.id === id);
      const slot = this.onlineGridSlot(idx, ids.length);
      const { pos, heading } = this.spawnPose(slot.t, slot.offset);
      remote.snap(
        {
          id,
          name: remote.name,
          color: lobby?.color ?? 0xe4eaf2,
          accent: lobby?.accent,
          kind: this.net.kind === "bike" ? "bike" : "car",
          x: pos.x,
          z: pos.z,
          h: heading,
          s: 0,
          g: "1",
          lap: 1,
        },
        now,
      );
    }
  }

  private disposeVehicleMesh(vehicle: Vehicle | undefined) {
    if (!vehicle) return;
    if (vehicle === this.player) {
      this.clearEngineSmoke();
      this.localWreckFire?.dispose();
      this.localWreckFire = null;
    }
    this.scene.remove(vehicle.mesh);
    disposeVehicleGroup(vehicle.mesh);
  }

  /** Rebuild player + AI meshes from garage (bots match player kind, except dev extras; keep own paint). */
  private applyGarageToWorld(force = false) {
    const next = loadGarage();
    if (isDriftTrack(this.trackId)) next.kind = "car";
    const currentKind = (this.player?.mesh.userData.kind as VehicleKind | undefined) ?? null;
    const currentPrimary = (this.player?.mesh.userData.bodyColor as number | undefined) ?? null;
    const currentAccent = (this.player?.mesh.userData.accentColor as number | undefined) ?? null;
    const unchanged =
      !force &&
      this.player &&
      this.rivals.length === CAR_PALETTE.rivals.length &&
      currentKind === next.kind &&
      currentPrimary === next.primary &&
      currentAccent === next.accent;
    this.garage = next;
    if (unchanged) return;

    // Ghost mesh is independent of garage rebuilds but must not linger across kind swaps.
    this.disposeGhost();

    const kind = this.garage.kind;
    const playerPos = this.player?.state.position.clone() ?? this.track.startPosition.clone();
    const playerHeading = this.player?.state.heading ?? this.track.startHeading;

    this.disposeVehicleMesh(this.player);
    for (const r of this.rivals) this.disposeVehicleMesh(r.vehicle);
    // Shells in flight referenced the old rival objects — drop them

    const playerMesh = createVehicle(kind, this.garage.primary, 7, this.garage.accent, {
      headlights: true,
    });
    this.scene.add(playerMesh);
    this.player = new Vehicle(playerMesh, playerPos, playerHeading, true);

    this.rivals = CAR_PALETTE.rivals.map((color, i) => {
      const slot = GRID[i + 1] ?? GRID[GRID.length - 1];
      const accent = CAR_PALETTE.rivalAccents[i] ?? 0xf0f4f8;
      // AI matches the player's class — bird uses car rivals.
      const rivalKind: VehicleKind = isDevGarageKind(kind) ? "car" : kind;
      // No SpotLight beams on AI — keeps MeshStandard fragment cost low
      const mesh = createVehicle(rivalKind, color, 11 + i * 3, accent);
      this.scene.add(mesh);
      const { pos, heading } = this.spawnPose(slot.t, slot.offset);
      return new RivalAI(new Vehicle(mesh, pos, heading, false), slot.offset, slot.skill, i);
    });
  }

  private spawnVehicles() {
    this.applyGarageToWorld();
  }

  /** @param opts.practice Test Drive — same world, no finish / podium.
   *  @param opts.solo Timed race with no AI rivals.
   *  @param opts.trackId Course to load; Start Race / Solo pass a random id.
   *  @param opts.weather Online only — host-committed room weather (never pickWeather). */
  startRace(opts: {
    practice?: boolean;
    solo?: boolean;
    trackId?: string;
    weather?: WeatherMode;
  } = {}) {
    this.practice = !!opts.practice;
    this.solo = !!opts.solo && !this.online;
    // Bird is a scout tool — practice (no finish/walls explode), keep AI cars visible.
    if (!this.online && this.garage.kind === "bird") {
      this.practice = true;
      this.solo = false;
    }
    const nextId = opts.trackId ?? this.trackId ?? DEFAULT_TRACK_ID;
    // Battle Event Mode only: thicker asphalt for item-box racing. Race / casual stay 1×.
    const battleWide =
      this.online &&
      (this.net.event?.mode === "battle" || this.eventGameMode === "battle");
    this.setActiveTrack(nextId, {
      menu: false,
      widthScale: battleWide ? BATTLE_TRACK_WIDTH_SCALE : 1,
    });
    if (!this.online) this.applyGarageToWorld();
    this.setAiVisible(!this.solo && !this.online);
    this.el.overlay.classList.add("hidden");
    this.el.mapSelect.classList.add("hidden");
    this.el.multiplayer.classList.add("hidden");
    this.el.garage.classList.add("hidden");
    // Invite JOIN after an Event claim leaves #finish up with the only copy of
    // the Cashu token; hiding it here without a backup strands the payout.
    // Silent: joinFromInvite already toasts under a user gesture when possible.
    this.preserveDisplayedEventPayout();
    this.el.finish.classList.add("hidden");
    this.el.pause.classList.add("hidden");
    this.el.leaderboard.classList.add("hidden");
    this.el.nameEntry.classList.add("hidden");
    this.hideAnimalHit();
    this.resetMapVote();
    this.el.pauseBtn.classList.remove("hidden");
    this.el.finishEyebrow.textContent = "SESSION COMPLETE";
    this.el.finishTitle.textContent = "FINISH";
    this.el.finalPlace.textContent = this.solo ? "1/1" : "1/6";
    this.finished = false;
    this.onlineFinishPending = false;
    this.pendingFinishMs = 0;
    this.stopSpectate();
    this.disposeGhost();
    this.paused = false;
    this.running = true;
    this.syncTouchControls();
    this.lap = 1;
    this.bestLap = Infinity;
    // Sector splits: best-ever reference loads per course/kind, progress restarts
    this.sectorRef = this.loadSectorRef();
    this.sectorIdx = 0;
    this.sectorStartMs = 0;
    this.el.delta.textContent = "";
    this.hideAnimalHit();
    this.pauseTotal = 0;
    this.pauseBegan = 0;
    // Timer starts when countdown hits GO — hold at zero until then
    this.raceStart = 0;
    this.lapStart = 0;
    this.input.clearDriveKeys();
    this.clearExplode(true);
    this.clearOnlineWreck();
    this.resetWallHits();
    // Online: host-chosen weather only. Solo/practice: random pick.
    // Never call pickWeather() while online — that used to overwrite the room choice.
    this.mpWeatherPreview = false;
    this.weather.setTrackRoot(this.track.group);
    // Light local rain (~320 pts) — online and solo share the same budget
    this.weather.setParticlesEnabled(true);
    const raceWeather = this.online
      ? normalizeWeatherMode(opts.weather ?? this.net.weather)
      : // Dev extras / drift always scout/race in daylight
        isDevGarageKind(this.garage.kind) || isDriftTrack(this.trackId)
        ? "dry"
        : pickWeather();
    if (this.online) this.net.weather = raceWeather;
    this.weather.setMode(raceWeather);

    if (this.online) {
      // Shared start-line grid for every human (sorted ids → same slots on all clients)
      this.snapOnlineStartingGrid();
    } else {
      // Solo: front of the start line. Test Drive: rearmost. AI race: GRID[0].
      const gridSlot = this.practice
        ? { t: PRACTICE_START_T, offset: PRACTICE_START_OFFSET }
        : this.solo
          ? { t: SOLO_START_T, offset: SOLO_START_OFFSET }
          : GRID[0]!;
      const { pos: spawn, heading } = this.spawnPose(gridSlot.t, gridSlot.offset);
      this.player.reset(spawn, heading);
      if (this.player.mesh.userData.kind === "bird") {
        this.player.state.position.y = 14;
        this.player.syncCollision();
      }
      this.resetSticky(this.player);
      this.lastT = this.projectSticky(this.player, this.player.state.position).t;
    }
    // World-stable sun aimed at the grid; shadow map warms on first live frame.
    this.weather.placeSun(this.player.state.position, { snap: true });
    this.shadowNeedsWarmup = true;
    // Spawned behind SF facing race direction — first armed wrap after a full lap
    this.crossedOnce = true;
    this.gates.reset();
    this.el.wrongWay.classList.add("hidden");
    this.snapCamera();

    if (!this.online && !this.solo) {
      this.rivals.forEach((r, i) => {
        const slot = GRID[i + 1] ?? GRID[GRID.length - 1];
        // Spawn already on their fixed invisible line, facing race direction
        const { pos, heading: h } = this.spawnPose(slot.t, r.racingOffset);
        r.vehicle.reset(pos, h);
        r.vehicle.state.speed = 0; // held on grid until GO
        r.disabledUntil = 0;
        this.resetSticky(r.vehicle);
        r.resetProgress();
      });
    }

    this.el.lap.innerHTML = this.practice ? "1" : `1<span>/${TOTAL_LAPS}</span>`;
    this.el.best.textContent = "--:--.---";
    this.el.gear.textContent = "1";
    this.el.time.textContent = formatTime(0);

    const canvas = this.renderer.domElement;
    canvas.tabIndex = 0;
    canvas.focus({ preventScroll: true });

    this.audio.stopRaceAudio();
    this.audio.unmute();
    this.syncMuteBtn();
    // Lines, ghost mesh, night-light count, and the first shadow pass happen
    // before 3-2-1. Doing them on GO or the first painted frame is the stall.
    this.warmRacePresentation();
    if ((isDevGarageKind(this.garage.kind) && !this.online) || this.roomSpectating) {
      // Scout / live watch — skip 3-2-1 so poses flow immediately.
      this.clearCountdown();
      this.releaseGrid();
    } else {
      this.beginCountdown();
    }
  }

  /**
   * Pay shader compile, shadow-map alloc, AI groove build, and ghost mesh
   * creation before the countdown is on screen.
   */
  private warmRacePresentation() {
    if (!this.player) return;
    const lamps = this._lampMeshes;
    lamps.length = 0;
    for (const r of this.rivals) {
      if (r.vehicle.mesh.visible) lamps.push(r.vehicle.mesh);
    }
    this.weather.update(0, this.player.state.position, this.player.state.heading, true, this.player.mesh, {
      particles: this.weather.mode === "rain",
      lampMeshes: lamps,
    });
    if (!this.online && !this.solo) {
      for (const r of this.rivals) r.warmLine(this.track.path);
    }
    this.spawnGhostFromBest();
    // First engine-smoke puff used to build the particle buffer mid-race (wall 9).
    if (this.perf.engineSmoke && this.effectsLevel !== "low") {
      this.ensureEngineSmoke();
      if (this.engineSmoke) this.engineSmoke.visible = false;
    }
    const holdGrid = !((isDevGarageKind(this.garage.kind) && !this.online) || this.roomSpectating);
    this.scene.updateMatrixWorld(true);
    this.renderer.shadowMap.needsUpdate = true;
    this.renderer.compile(this.scene, this.camera);
    this.renderer.render(this.scene, this.camera);
    this.shadowNeedsWarmup = false;
    if (holdGrid) this.ghostPlayer?.setVisible(false);
  }

  private beginCountdown() {
    this.countdownIndex = 0;
    this.countdownStepAt = performance.now();
    this.showCountdownStep(COUNTDOWN_STEPS[0]);
  }

  private clearCountdown() {
    this.countdownIndex = -1;
    this.el.countdown.classList.add("hidden");
    this.el.countdown.classList.remove("go");
    this.el.countdown.textContent = "";
  }

  private showCountdownStep(label: (typeof COUNTDOWN_STEPS)[number]) {
    const el = this.el.countdown;
    el.setAttribute("translate", "no");
    el.dataset.label = label;
    el.classList.toggle("go", label === "GO");
    el.textContent = label;
    el.classList.remove("hidden");
    // Retrigger CSS pulse without a forced layout read (offsetWidth stalls a frame).
    el.style.animation = "none";
    requestAnimationFrame(() => {
      if (el.dataset.label === label) el.style.animation = "";
    });
    this.audio.playCountdown(label);
  }

  /** Advance 3→2→1→GO; release controls when GO appears. */
  private tickCountdown(now: number) {
    if (this.countdownIndex < 0) return;
    if (now - this.countdownStepAt < COUNTDOWN_STEP_MS) return;

    this.countdownIndex += 1;
    this.countdownStepAt = now;

    if (this.countdownIndex >= COUNTDOWN_STEPS.length) {
      this.clearCountdown();
      return;
    }

    const label = COUNTDOWN_STEPS[this.countdownIndex]!;
    this.showCountdownStep(label);
    if (label === "GO") this.releaseGrid();
  }

  private releaseGrid() {
    this.raceStart = this.raceNow();
    this.lapStart = this.raceStart;
    this.sectorIdx = 0;
    // First lap: arm the S1 timer exactly at GO so S1 gets a clean reference
    this.sectorStartMs = this.raceStart;
    this.startRaceDriveAudio();
    this.ghostRecorder.reset();
    this.ghostPlayer?.setVisible(true);
    if (!this.online && !this.solo) {
      for (const r of this.rivals) {
        r.vehicle.state.speed = 5; // modest roll — soft launch still ramps throttle
      }
    }
  }

  /** Procedural car/bike engines (same speed curve; timbre differs). */
  private startRaceDriveAudio() {
    this.audio.stopMenuMusic();
    // Engine starts on the first updateDriveEngine frame after GO.
  }

  /** Shared car/bike engine + gear-shift cue (bird is silent). */
  private tickDriveAudio(throttle: number) {
    if (!this.player || this.onlineWrecked || this.finished) {
      this.audio.stopDriveEngine();
      return;
    }
    const kind = this.player.mesh.userData.kind as string;
    if (kind === "bird") {
      this.audio.stopDriveEngine();
      return;
    }
    const engineKind = kind === "bike" ? "bike" : "car";
    this.audio.updateDriveEngine(
      engineKind,
      this.player.state.speed,
      throttle,
      this.player.state.gear,
    );
  }

  private get countingDown() {
    return this.countdownIndex >= 0;
  }

  /** True while cars are held (before GO). GO itself has released controls. */
  private get gridHeld() {
    return this.countdownIndex >= 0 && this.countdownIndex < COUNTDOWN_STEPS.length - 1;
  }

  pause() {
    if (!this.running || this.finished || this.paused || this.exploding) return;
    if (this.spectating) {
      this.exitSpectate();
      return;
    }
    this.paused = true;
    this.pauseBegan = performance.now();
    this.input.clearDriveKeys();
    this.audio.mute();
    this.audio.stopRaceAudio();
    const pauseTag = this.el.pause.querySelector(".tagline");
    if (pauseTag) {
      pauseTag.textContent = this.onlineWrecked
        ? "Out of the race · home to leave"
        : "Race frozen · press Esc to resume";
    }
    this.el.pause.classList.remove("hidden");
    this.el.pauseBtn.classList.add("hidden");
    this.syncTouchControls();
    this.syncMuteBtn();
  }

  resume() {
    if (!this.paused) return;
    const pausedFor = performance.now() - this.pauseBegan;
    this.pauseTotal += pausedFor;
    if (this.countingDown) this.countdownStepAt += pausedFor;
    this.paused = false;
    this.audio.unmute();
    // Drive audio only after GO (gridHeld covers 3-2-1); wrecked racers stay silent.
    if (!this.gridHeld && !this.onlineWrecked && !this.finished) this.startRaceDriveAudio();
    this.el.pause.classList.add("hidden");
    this.el.pauseBtn.classList.remove("hidden");
    this.syncTouchControls();
    this.syncMuteBtn();
    this.lastFrame = performance.now();
    this.input.clearDriveKeys();
    this.renderer.domElement.focus({ preventScroll: true });
    if (this.onlineWrecked || this.onlineFinishPending) this.enterSpectate();
  }

  /** Sticky track projection: global search only on first use (spawn/reset),
   *  then a narrow window around the last known t. */
  private projectSticky(key: object, position: THREE.Vector3) {
    const prev = this.stickyT.get(key);
    const proj =
      prev === undefined
        ? projectOnTrack(this.track.path, position)
        : projectOnTrackNear(this.track.path, position, prev);
    this.stickyT.set(key, proj.t);
    return proj;
  }

  private resetSticky(key: object) {
    this.stickyT.delete(key);
  }

  private raceNow() {
    const extra = this.paused ? performance.now() - this.pauseBegan : 0;
    return performance.now() - this.pauseTotal - extra;
  }

  /** FPS scaler disabled — quality comes only from Settings. */
  private updatePerfThrottle(_now: number) {
    /* no-op: Settings owns graphics tier */
  }

  private onResize() {
    this.viewport = viewportSize();
    const { w, h } = this.viewport;
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, this.perf.maxPixelRatio));
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.rearLayoutKey = "";
  }

  private frame() {
    const now = performance.now();
    // Hidden tab: skip sim + both scene passes (no GPU work, no dt spike on return)
    if (document.visibilityState === "hidden") {
      this.lastFrame = now;
      return;
    }
    const rawDeltaMs = now - this.lastFrame;
    const dt = Math.min(rawDeltaMs / 1000, 0.05);
    this.lastFrame = now;
    this.phonePad.setScreen(this.running && !this.finished && !this.paused ? "drive" : "menu");
    // FPS scaler: watch real frame pacing; under load drop minimap/rain — never
    // skip shadow-map rebuilds (that lagged behind the car and looked janky).
    this.fpsEmaMs += (Math.min(rawDeltaMs, 100) - this.fpsEmaMs) * 0.05;
    this.updatePerfThrottle(now);

    // Always interpolate remotes (cheap) even if paused locally
    if (this.remotes.size > 0) {
      const remoteViewportWidth = this.renderer.domElement.clientWidth;
      const remoteViewportHeight = this.renderer.domElement.clientHeight;
      for (const remote of this.remotes.values()) {
        remote.update(now, this.camera, remoteViewportWidth, remoteViewportHeight);
      }
    }
    // Best-race ghost follows the live race clock (GO → finish) in Solo Race.
    if (this.ghostPlayer && this.running && this.raceStart > 0 && !this.gridHeld) {
      this.ghostPlayer.update(this.raceNow() - this.raceStart);
    }

    const inputPeek = this.input.getState();
    this.birdLookDown =
      this.player?.mesh.userData.kind === "bird" && inputPeek.lookDown;
    // Online mode skips the second full scene render; smooth input/physics matter
    // more than the rearview inset and this roughly halves race rendering work.
    // Rearview is a second full scene pass — keep off for race FPS.
    this.wantRearview = false;
    if (inputPeek.pause) {
      if (this.spectating) this.exitSpectate();
      else if (this.paused) this.resume();
      else if (this.running && !this.finished && !this.exploding) this.pause();
    }
    // Space / pad A cycles spectate targets (edge-triggered).
    if (this.spectating) {
      const jump = inputPeek.jump;
      if (jump && !this.spectateJumpHeld) this.cycleSpectateTarget(1);
      this.spectateJumpHeld = jump;
    } else {
      this.spectateJumpHeld = false;
    }

    if (this.running && !this.paused && (!this.finished || this.online)) {
      if (this.exploding) {
        this.updateExplode(dt);
        this.updateCamera(dt);
        if (performance.now() >= this.explodeRestartAt) {
          this.startRace({
            practice: this.practice,
            solo: this.solo,
            trackId: this.trackId,
          });
        }
      } else {
        if (this.countingDown) this.tickCountdown(now);

        if (this.gridHeld) {
          // Frozen on grid through 3-2-1. Network poses are ignored until GO.
          this.updateHud();
          this.updateCamera(dt);
        } else {
          // After finishing online, driving input is ignored — the car coasts to
          // a stop and keeps streaming poses so remotes watch the same settled
          // car we see (instead of a frozen mid-corner ghost).
          let input = inputPeek;
          if (
            (this.finished && this.online) ||
            this.onlineWrecked ||
            this.roomSpectating
          ) {
            const c = this._coastInput;
            c.pause = inputPeek.pause;
            c.fire = false;
            input = c;
          }
          if (input.reset && !this.onlineWrecked && !this.roomSpectating) {
            this.player.reset(this.track.startPosition.clone(), this.track.startHeading);
            if (this.player.mesh.userData.kind === "bird") {
              this.player.state.position.y = 14;
              this.player.syncCollision();
            }
            this.resetSticky(this.player);
            this.lastT = this.projectSticky(this.player, this.player.state.position).t;
            this.gates.reset();
            // Reset arm — delta hides until the next boundary is crossed again
            this.sectorIdx = 0;
            this.sectorStartMs = 0;
            this.el.delta.textContent = "";
            this.el.wrongWay.classList.add("hidden");
            this.snapCamera();
          }

          // Launch ramp: cars pull away gently then build power through the
          // gears off the line. GOD MODE (dev only) gives AI the same ramp
          // times a big multiplier. On City Circuit only, player + AI also
          // share an extra max-speed / accel scale.
          const launch = this.launchPower();
          const cityGod =
            this.godMode && this.trackId === CITY_TRACK_ID ? GOD_MODE_CITY_SPEED : 1;
          this.player.powerMul = launch * cityGod;
          const aiPower =
            launch * (this.godMode ? GOD_MODE_AI_POWER : 1) * cityGod;
          for (const r of this.rivals) r.godBoost = aiPower;

          this.player.update(dt, input);
          if (this.onlineWrecked || this.roomSpectating) {
            this.player.state.speed = 0;
            this.player.state.steerAngle = 0;
            this.player.syncCollision();
          }
          this.sampleGhostPose();
          // After mesh pose is final so the burn stays glued to the wreck.
          this.localWreckFire?.update(dt);
          this.tickDriveAudio(input.throttle);
          if (this.onlineWrecked || this.roomSpectating) {
            this.player.syncCollision();
          } else if (this.player.mesh.userData.kind === "bird") {
            // Free-fly scout — no track walls; clamp at map ground edge.
            this.clampBirdToWorld();
            this.projectSticky(this.player, this.player.state.position);
          } else {
            const onWall = this.keepOnTrack(this.player);
            this.notePlayerWallHit(onWall, dt);
          }

          if (!this.online && !this.solo) {
            // keepOnTrack already refreshed sticky t — reuse instead of projecting again
            const playerT = this.stickyT.get(this.player) ?? this.projectSticky(this.player, this.player.state.position).t;
            const cars = this.fillPack();
            for (const r of this.rivals) {
              r.update(dt, this.track.path, playerT, now * 0.001, cars);
              this.keepOnTrack(r.vehicle);
            }
            // Race mode: AI that complete TOTAL_LAPS finish ahead; practice never ends for them
            if (!this.practice) {
              for (const r of this.rivals) {
                if (!r.raceDone && r.laps >= TOTAL_LAPS) r.markRaceDone();
              }
            }
            this.resolveCollisions();
          } else if (this.online) {
            // Solo lobby: skip 30Hz pose spam — nobody is interpolating you.
            if (this.remotes.size > 0) {
              this.net.maybeSendPose(dt, {
                x: this.player.state.position.x,
                z: this.player.state.position.z,
                h: this.player.state.heading,
                s: this.onlineWrecked ? 0 : this.player.state.speed,
                g: this.player.gearLabel,
                lap: this.lap,
              });
              if (!this.onlineWrecked) {
                this.resolveRemoteCollisions();
                this.tickWreckContact(dt);
              }
            }
            this.pingTimer += dt;
            if (this.pingTimer > 2) {
              this.pingTimer = 0;
              // NetClient already runs a 2s ping loop — only refresh the status line.
              if (this.net.connected) {
                this.setNetStatus(`Sats Racer · ${this.net.room}`, "ok");
              }
            }
          }

          if (!this.exploding) {
            if (!this.onlineWrecked && !this.finished) this.updateLaps();
            this.tickBattleCubes(now * 0.001);
            this.updateHud();
            this.updateCamera(dt);
          } else {
            this.updateCamera(dt);
          }
        }
      }
      this.updateWildlife(dt);
      if (this.onlineWrecked && this.wreckBannerUntil > 0 && now >= this.wreckBannerUntil) {
        this.el.explodeFlash.classList.add("hidden");
        this.wreckBannerUntil = 0;
      }
      if (!this.exploding) this.tickEngineSmoke(dt);
      // Crush/shot debris animates even when the player isn't mid-explosion
      if (!this.exploding && this.explodeParts.length > 0) this.updateExplode(dt);
    } else if (this.paused) {
      this.updateCamera(0);
    } else if (!this.running && !this.finished) {
      // Home / lobby backdrop: orbit only — no wildlife sim (was a major menu hitch)
      const t = now * 0.0002;
      const p = this.track.startPosition;
      this.camera.position.set(p.x + Math.cos(t) * 18, 7, p.z + Math.sin(t) * 18);
      this.camera.lookAt(p.x, 1.2, p.z);
    } else if (this.finished) {
      this.updateCamera(dt);
    }

    if (this.weather) {
      // Keep night headlights on while paused (not only while unpaused "racing").
      const sessionLive = this.running && (!this.finished || this.onlineFinishPending || this.spectating);
      const preview = this.mpWeatherPreview && !sessionLive;
      let pos = this.player?.state.position ?? this.track.startPosition;
      let heading = this.player?.state.heading ?? this.track.startHeading;
      if (this.spectating && this.spectateTargetId) {
        const remote = this.remotes.get(this.spectateTargetId);
        if (remote) {
          pos = remote.mesh.position;
          heading = remote.mesh.rotation.y;
        }
      }
      // AI + remotes: emissive lamps only (player SpotLights come from createVehicle opts)
      const lamps = this._lampMeshes;
      lamps.length = 0;
      for (const r of this.rivals) {
        if (r.vehicle.mesh.visible) lamps.push(r.vehicle.mesh);
      }
      for (const remote of this.remotes.values()) lamps.push(remote.mesh);
      this.weather.update(dt, pos, heading, sessionLive, this.player?.mesh, {
        // Under load, skip rain particle sim (lights/fog/sun follow stay on).
        particles: (sessionLive || preview) && !this.perfThrottle,
        lampMeshes: lamps,
        preview,
      });
    }

    this.renderViews();
  }

  /** Player + rivals into reused `_pack` (AI neighbors + collision pairs). */
  private fillPack(): Vehicle[] {
    const pack = this._pack;
    pack.length = 0;
    pack.push(this.player);
    // Crushed/shot rivals are gone — nobody dodges or bumps a ghost
    for (const r of this.rivals) {
      if (r.disabledUntil > 0) continue;
      pack.push(r.vehicle);
    }
    return pack;
  }

  /** Main chase cam + always-on bottom-right rearview mirror inset while driving. */
  private renderViews() {
    const { w, h } = this.viewport;
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, w, h);
    this.renderer.autoClear = true;
    // Rearview reuses the main pass shadow map (autoUpdate=false).
    // High redraws every frame so contact shadows don't lag a frame and snap.
    // Mid/low stay on half-rate — a 2048 soft map every frame is what hitching felt like.
    const liveShadows =
      this.running && !this.paused && (!this.finished || this.onlineFinishPending || this.spectating);
    if (liveShadows) {
      this.shadowFrame += 1;
      const everyFrame = this.qualityTier === "high";
      this.renderer.shadowMap.needsUpdate =
        this.shadowNeedsWarmup || everyFrame || this.shadowFrame % 2 === 0;
    } else {
      this.renderer.shadowMap.needsUpdate = this.shadowNeedsWarmup;
    }
    if (this.shadowNeedsWarmup) this.shadowNeedsWarmup = false;
    this.renderer.render(this.scene, this.camera);

    if (!this.wantRearview || !this.player) {
      this.el.rearview.classList.add("hidden");
      this.rearLayoutKey = "";
      return;
    }

    // Bottom-right corner — mirrors minimap’s bottom inset, opposite side
    const mw = Math.floor(Math.min(220, w * 0.18));
    const mh = Math.floor(mw * 0.52);
    const rightPad = Math.floor(Math.min(22, w * 0.02));
    // Clear speed HUD; on touch, also clear the on-screen pedals
    const bottomPad = Math.floor(
      Math.min(this.touchMode ? 200 : 118, h * (this.touchMode ? 0.28 : 0.155)),
    );
    const mx = w - mw - rightPad;
    const my = bottomPad; // WebGL origin is bottom-left

    this.updateRearCamera();
    const aspect = mw / mh;
    if (aspect !== this._rearAspect) {
      this._rearAspect = aspect;
      this.rearCamera.aspect = aspect;
      this.rearCamera.updateProjectionMatrix();
    }

    this.renderer.autoClear = false;
    this.renderer.clearDepth();
    this.renderer.setScissorTest(true);
    this.renderer.setScissor(mx, my, mw, mh);
    this.renderer.setViewport(mx, my, mw, mh);
    this.renderer.render(this.scene, this.rearCamera);
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, w, h);
    this.renderer.autoClear = true;

    const frame = this.el.rearview;
    frame.classList.remove("hidden");
    const layoutKey = `${mw}x${mh}@${mx},${h - mh - bottomPad}`;
    if (this.rearLayoutKey !== layoutKey) {
      this.rearLayoutKey = layoutKey;
      frame.style.width = `${mw}px`;
      frame.style.height = `${mh}px`;
      frame.style.left = `${mx}px`;
      frame.style.top = `${h - mh - bottomPad}px`;
      frame.style.right = "auto";
      frame.style.bottom = "auto";
    }
  }

  /** Look behind the car from just above the roof. */
  private updateRearCamera() {
    const s = this.player.state;
    const hx = Math.sin(s.heading);
    const hz = Math.cos(s.heading);
    this.rearCamera.position.set(
      s.position.x - hx * 0.35,
      1.95 + s.position.y,
      s.position.z - hz * 0.35,
    );
    this.rearCamera.lookAt(
      s.position.x - hx * 28,
      1.1 + s.position.y,
      s.position.z - hz * 28,
    );
  }

  /** Track edges are invisible walls: clamp lateral position at the edge and
   *  scrub only the velocity component pressing into the wall, so the car
   *  slides along it instead of bouncing or teleporting.
   *  @returns true while the vehicle is contacting / clamped to a wall. */
  private keepOnTrack(v: Vehicle): boolean {
    const proj = this.projectSticky(v, v.state.position);
    // Bikes get a narrower wall margin than cars — the hitbox matches the machine.
    const margin = v.mesh.userData.kind === "bike" ? 0.35 : 0.55;
    const wall = this.track.width / 2 - margin;
    const d = proj.distanceFromCenter;
    let touching = false;
    if (Math.abs(d) > wall) {
      touching = true;
      const side = Math.sign(d);
      this._wallN.set(-proj.tangent.z, 0, proj.tangent.x);
      // Remove only the lateral excess — tangential motion is untouched
      v.state.position.addScaledVector(this._wallN, side * wall - d);

      const s = v.state;
      // Player only: remember which CAR side the wall is on — wall damage
      // scuffs land on that side (track-space side alone flips with heading).
      if (v === this.player) {
        const carSide =
          (Math.cos(s.heading) * this._wallN.x - Math.sin(s.heading) * this._wallN.z) * side;
        this.lastWallSideCar = Math.sign(carSide) || 1;
      }
      const intoWall = (Math.sin(s.heading) * this._wallN.x + Math.cos(s.heading) * this._wallN.z) * side;
      if (s.speed * intoWall > 0) {
        s.speed *= 1 - intoWall * intoWall;
      }
    }
    this.applyTrackGrade(v, proj.t);
    if (touching || this.track.heightAt) v.syncCollision();
    return touching;
  }

  /** Sample yard-drift centerline height after planar physics. Other tracks stay at y=0. */
  private applyTrackGrade(v: Vehicle, t: number) {
    const heightAt = this.track.heightAt;
    if (!heightAt) {
      v.state.position.y = 0;
      v.state.groundPitch = 0;
      return;
    }
    v.state.position.y = heightAt(t);
    const grade = this.track.gradeAt?.(t) ?? 0;
    v.state.groundPitch = -Math.atan(grade);
  }

  /** Edge-trigger + cooldown: count a hit when contact starts, not every scrape frame. */
  private notePlayerWallHit(touching: boolean, dt: number) {
    // Test Drive: walls still bounce, but no hit count / explode.
    if (this.practice) {
      this.wallTouching = touching;
      return;
    }
    if (this.exploding || this.onlineWrecked || this.gridHeld) {
      this.wallTouching = touching;
      return;
    }
    this.wallHitCooldown = Math.max(0, this.wallHitCooldown - dt);
    if (touching && !this.wallTouching && this.wallHitCooldown <= 0) {
      this.wallHits += 1;
      this.wallHitCooldown = WALL_HIT_COOLDOWN;
      this.applyWallDamage(this.wallHits);
      this.updateWallHitsHud();
      if (this.wallHits >= WALL_HIT_LIMIT) {
        this.triggerExplode();
      }
    }
    this.wallTouching = touching;
  }

  private resetWallHits() {
    this.wallHits = 0;
    this.wallTouching = false;
    this.wallHitCooldown = 0;
    this.restoreBodywork();
    this.updateWallHitsHud();
  }

  private restoreBodywork() {
    for (const s of this.damageScuffs) s.removeFromParent();
    this.damageScuffs.length = 0;
    for (const p of this.damagePanels) {
      p.mesh.rotation.x = p.rx;
      p.mesh.rotation.z = p.rz;
    }
    this.damagePanels.length = 0;
    if (this.damageGlass) {
      this.damageGlass.mat.color.setHex(this.damageGlass.color);
      this.damageGlass.mat.roughness = this.damageGlass.rough;
      this.damageGlass = null;
    }
    if (this.damageBodyEmissive) {
      this.damageBodyEmissive.mat.emissiveIntensity = this.damageBodyEmissive.emission;
      this.damageBodyEmissive = null;
    }
    this.clearEngineSmoke();
  }

  /**
   * Progressive body damage — every counted wall hit adds a scuff on the
   * wall side; at ≥4 hits the named panels (hood/tank + ducktail/tail) hang
   * loose; at ≥8 the windshield looks smashed; paint dulls slightly per hit.
   * At 9 the engine smokes; at 10 it explodes. All visual until explode.
   */
  private applyWallDamage(hitCount: number) {
    const root = this.player?.mesh;
    if (!root) return;
    const isBike = root.userData.kind === "bike";
    const halfWidth = isBike ? 0.32 : 1.08;
    const yBase = isBike ? 0.55 : 0.4;
    const zSpan = isBike ? 0.9 : 1.35;

    // 1 scuff per hit, capped at 5 — thrown at the remembered wall side
    if (this.damageScuffs.length < 5) {
      const scuff = new THREE.Mesh(this._scuffGeo, this._scuffMat);
      scuff.position.set(
        this.lastWallSideCar * halfWidth,
        yBase + Math.random() * 0.22,
        (Math.random() - 0.5) * zSpan * 2,
      );
      root.add(scuff);
      this.damageScuffs.push(scuff);
    }

    // Body paint dulls a touch each hit (snapshot the pristine emission once)
    const bodyMat = root.userData.bodyMaterial as THREE.MeshStandardMaterial | undefined;
    if (bodyMat) {
      if (!this.damageBodyEmissive) {
        this.damageBodyEmissive = { mat: bodyMat, emission: bodyMat.emissiveIntensity };
      }
      bodyMat.emissiveIntensity = Math.max(0.02, bodyMat.emissiveIntensity - 0.012);
    }

    // Loose panels from the 4th hit on
    if (hitCount >= 4) {
      for (const name of ["panel-hood", "panel-tail"] as const) {
        if (this.damagePanels.some((p) => p.mesh.name === name)) continue;
        const panel = root.getObjectByName(name) as THREE.Mesh | undefined;
        if (!panel) continue;
        this.damagePanels.push({ mesh: panel, rx: panel.rotation.x, rz: panel.rotation.z });
        panel.rotation.x = panel.rotation.x + (name === "panel-hood" ? 0.085 : -0.07);
        panel.rotation.z = panel.rotation.z + (Math.random() < 0.5 ? 0.06 : -0.06);
      }
    }

    // Smashed glass from the 8th hit on
    if (hitCount >= 8 && !this.damageGlass) {
      const glass = root.getObjectByName("glass-front") as THREE.Mesh | undefined;
      const glassMat = glass?.material;
      if (glassMat instanceof THREE.MeshStandardMaterial) {
        this.damageGlass = {
          mat: glassMat,
          color: glassMat.color.getHex(),
          rough: glassMat.roughness,
        };
        glassMat.color.setHex(0x8fa4b8);
        glassMat.roughness = 0.85;
      }
    }
  }

  /** Local point on the vehicle where engine smoke leaks (hood / motor / stacks). */
  private engineSmokeOrigin(kind: string): { x: number; y: number; z: number } {
    if (kind === "bike") return { x: 0, y: 0.72, z: 0.04 };
    return { x: 0, y: 0.9, z: 1.12 };
  }

  private smokeTexture(): THREE.CanvasTexture {
    if (this.engineSmokeTex) return this.engineSmokeTex;
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 64;
    const ctx = c.getContext("2d")!;
    const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
    g.addColorStop(0, "rgba(55,55,55,0.98)");
    g.addColorStop(0.22, "rgba(40,40,40,0.82)");
    g.addColorStop(0.55, "rgba(28,28,28,0.45)");
    g.addColorStop(1, "rgba(18,18,18,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
    const tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    this.engineSmokeTex = tex;
    return tex;
  }

  private clearEngineSmoke() {
    if (!this.engineSmoke) {
      this.engineSmokeLife = null;
      this.engineSmokeVel = null;
      return;
    }
    this.engineSmoke.removeFromParent();
    this.engineSmoke.geometry.dispose();
    const mat = this.engineSmoke.material as THREE.PointsMaterial;
    mat.map = null;
    mat.dispose();
    this.engineSmoke = null;
    this.engineSmokeLife = null;
    this.engineSmokeVel = null;
  }

  /** Spawn a puff at the engine in world space, with wind relative to vehicle speed. */
  private emitEngineSmokePuff(
    i: number,
    positions: Float32Array,
    vel: Float32Array,
    life: Float32Array,
  ) {
    const root = this.player.mesh;
    const local = this.engineSmokeOrigin(String(root.userData.kind ?? "car"));
    this._smokeWorld.set(local.x, local.y, local.z);
    root.updateMatrixWorld();
    root.localToWorld(this._smokeWorld);
    const i3 = i * 3;
    positions[i3] = this._smokeWorld.x + (Math.random() - 0.5) * 0.48;
    positions[i3 + 1] = this._smokeWorld.y + Math.random() * 0.18;
    positions[i3 + 2] = this._smokeWorld.z + (Math.random() - 0.5) * 0.4;

    const spd = this.player.state.speed;
    const abs = Math.abs(spd);
    const hx = Math.sin(this.player.state.heading);
    const hz = Math.cos(this.player.state.heading);
    // Relative wind washes the puff back over the body (~hood to tail in ~0.4s).
    const wash = 2.6 + abs * 0.15;
    const along = spd - Math.sign(spd || 1) * wash;
    const jitter = 1.5 + abs * 0.04;
    vel[i3] = hx * along + (Math.random() - 0.5) * jitter;
    vel[i3 + 1] = 0.55 + Math.random() * 0.7;
    vel[i3 + 2] = hz * along + (Math.random() - 0.5) * jitter;
    life[i] = 2.2 + Math.random() * 1.4;
  }

  private ensureEngineSmoke() {
    if (this.engineSmoke && this.engineSmoke.parent === this.scene) {
      const n = this.engineSmoke.geometry.getAttribute("position")?.count ?? 0;
      if (n === ENGINE_SMOKE_COUNT) {
        this.engineSmoke.visible = true;
        return;
      }
    }
    this.clearEngineSmoke();
    const count = ENGINE_SMOKE_COUNT;
    const positions = new Float32Array(count * 3);
    const life = new Float32Array(count);
    const vel = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      this.emitEngineSmokePuff(i, positions, vel, life);
      // Seed a wake so the trail is visible immediately.
      const t = Math.random() * 0.7;
      const i3 = i * 3;
      positions[i3]! += vel[i3]! * t;
      positions[i3 + 1]! += vel[i3 + 1]! * t;
      positions[i3 + 2]! += vel[i3 + 2]! * t;
      life[i]! = Math.max(0.15, life[i]! - t * 0.7);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      map: this.smokeTexture(),
      color: 0x2a2a2a,
      size: 1.7,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      sizeAttenuation: true,
    });
    const pts = new THREE.Points(geo, mat);
    pts.name = "engine-smoke";
    pts.frustumCulled = false;
    pts.renderOrder = 3;
    this.scene.add(pts);
    this.engineSmoke = pts;
    this.engineSmokeLife = life;
    this.engineSmokeVel = vel;
  }

  private tickEngineSmoke(dt: number) {
    if (!this.perf.engineSmoke || this.effectsLevel === "low") {
      if (this.engineSmoke) this.engineSmoke.visible = false;
      return;
    }
    const smoking = this.wallHits === ENGINE_SMOKE_HITS && !this.practice && !this.exploding && !this.onlineWrecked;
    if (!smoking) {
      if (this.engineSmoke) this.engineSmoke.visible = false;
      return;
    }
    this.ensureEngineSmoke();
    const pts = this.engineSmoke;
    const life = this.engineSmokeLife;
    const vel = this.engineSmokeVel;
    if (!pts || !life || !vel || !this.player) return;
    const pos = pts.geometry.getAttribute("position") as THREE.BufferAttribute;
    const arr = pos.array as Float32Array;
    const dtClamped = Math.min(dt, 0.05);
    const drag = Math.exp(-0.45 * dtClamped);
    for (let i = 0; i < life.length; i++) {
      // Slower fade → longer trail; higher count still yields more respawns/s.
      life[i]! -= dtClamped * (0.32 + Math.random() * 0.14);
      const i3 = i * 3;
      if (life[i]! <= 0) {
        this.emitEngineSmokePuff(i, arr, vel, life);
        continue;
      }
      vel[i3]! += (Math.random() - 0.5) * 3.2 * dtClamped;
      vel[i3 + 1]! += 1.35 * dtClamped;
      vel[i3 + 2]! += (Math.random() - 0.5) * 3.2 * dtClamped;
      vel[i3]! *= drag;
      vel[i3 + 1]! *= drag;
      vel[i3 + 2]! *= drag;
      arr[i3]! += vel[i3]! * dtClamped;
      arr[i3 + 1]! += vel[i3 + 1]! * dtClamped;
      arr[i3 + 2]! += vel[i3 + 2]! * dtClamped;
    }
    pos.needsUpdate = true;
  }

  private updateWallHitsHud() {
    const el = this.el.wallHits;
    const block = el.parentElement;
    // Hide WALL n/10 in Test Drive; show + reset for real races.
    block?.classList.toggle("hidden", this.practice);
    if (this.practice) return;
    el.textContent = `${this.wallHits}/${WALL_HIT_LIMIT}`;
    el.classList.toggle("warn", this.wallHits >= 6 && this.wallHits < 9);
    el.classList.toggle("danger", this.wallHits >= 9);
  }

  private triggerExplode() {
    if (this.exploding || this.onlineWrecked) return;
    if (this.online) {
      this.igniteLocal("You crashed — on fire");
      this.net.reportCrash();
      return;
    }
    this.exploding = true;
    this.explodeRestartAt = performance.now() + EXPLODE_RESTART_MS;
    this.player.state.speed = 0;
    this.player.state.steerAngle = 0;
    this.player.syncCollision();
    this.player.mesh.visible = false;
    this.input.clearDriveKeys();
    this.el.wrongWay.classList.add("hidden");
    this.el.explodeFlash.textContent = "DESTROYED";
    this.el.explodeFlash.classList.remove("hidden");
    this.syncTouchControls();
    this.audio.stopRaceAudio();
    this.audio.playExplode();
    this.clearEngineSmoke();
    this.spawnExplodeFx();
  }

  /** Freeze the local car as a burning wreck (multiplayer / event). */
  private igniteLocal(_toast?: string) {
    if (this.onlineWrecked || !this.player) return;
    this.onlineWrecked = true;
    if (this.net.id) this.wreckedIds.add(this.net.id);
    this.player.state.speed = 0;
    this.player.state.steerAngle = 0;
    this.player.syncCollision();
    this.player.mesh.visible = true;
    this.input.clearDriveKeys();
    this.el.wrongWay.classList.add("hidden");
    this.el.explodeFlash.textContent = "ON FIRE";
    this.el.explodeFlash.classList.remove("hidden");
    this.wreckBannerUntil = performance.now() + 2400;
    this.syncTouchControls();
    this.audio.playExplode();
    this.clearEngineSmoke();
    this.localWreckFire ??= new WreckFire(this.player.mesh, this.scene);
    if (_toast) this.showToast(_toast);
    this.enterSpectate();
  }

  private clearOnlineWreck() {
    this.onlineWrecked = false;
    this.wreckBannerUntil = 0;
    this.wreckedIds.clear();
    this.wreckContactS = 0;
    this.localWreckFire?.dispose();
    this.localWreckFire = null;
    for (const remote of this.remotes.values()) remote.clearFire();
    if (this.el.explodeFlash.textContent === "ON FIRE") {
      this.el.explodeFlash.classList.add("hidden");
      this.el.explodeFlash.textContent = "DESTROYED";
    }
  }

  /** Server says this racer is burning — no grid reset / chain reaction. */
  private applyOnlineWreck(id: string, name: string) {
    if (!this.online || !this.running) return;
    this.wreckedIds.add(id);
    if (id === this.net.id) {
      // Server dropped our finish (wreckedIds gate) but the client may already
      // have set finished/onlineFinishPending. Stay a wreck, not a phantom finisher —
      // otherwise fieldReset early-outs and Pause/Home stay locked.
      if (this.finished || this.onlineFinishPending) {
        this.finished = false;
        this.onlineFinishPending = false;
        this.pendingFinishMs = 0;
      }
      this.igniteLocal(this.onlineWrecked ? undefined : "You caught fire");
      return;
    }
    this.remotes.get(id)?.setOnFire();
    this.showToast(`${name} is on fire`);
  }

  /**
   * Local backup for fire spread: stay on a burning wreck for 3s → ignite.
   * Server does the same from poses; this catches grinding the visual wreck.
   */
  private tickWreckContact(dt: number) {
    if (!this.online || this.onlineWrecked || this.finished || this.gridHeld) {
      this.wreckContactS = 0;
      return;
    }
    let touching = false;
    for (const remote of this.remotes.values()) {
      if (!remote.wrecked && !this.wreckedIds.has(remote.id)) continue;
      const dx = remote.mesh.position.x - this.player.state.position.x;
      const dz = remote.mesh.position.z - this.player.state.position.z;
      const reach = (remote.kind === "bike" ? 1.1 : 1.7) + this.vehicleRadius(this.player) + 1.6;
      if (dx * dx + dz * dz < reach * reach) {
        touching = true;
        break;
      }
    }
    if (touching) this.wreckContactS += dt;
    else this.wreckContactS = Math.max(0, this.wreckContactS - dt * 0.4);
    if (this.wreckContactS < 3) return;
    this.wreckContactS = 0;
    this.igniteLocal("You caught fire");
    this.net.reportCrash();
  }

  /** Everyone burned — back on the grid. Idempotent for the exploding client + remotes. */
  private applyOnlineFieldReset() {
    // Server still `phase: racing` — honor fieldReset even if we locally "finished"
    // after a silent wrecked finish reject (otherwise sole survivors soft-lock).
    if (!this.online || !this.running) return;
    const now = performance.now();
    if (now - this.lastFieldResetAt < 1500) return;
    this.lastFieldResetAt = now;
    this.finished = false;
    this.onlineFinishPending = false;
    this.pendingFinishMs = 0;
    this.stopSpectate();
    this.clearOnlineWreck();
    this.resetWallHits();
    this.paused = false;
    this.el.pause.classList.add("hidden");
    this.el.pauseBtn.classList.remove("hidden");
    this.el.finish.classList.add("hidden");
    this.el.wrongWay.classList.add("hidden");
    this.el.explodeFlash.classList.add("hidden");
    this.el.explodeFlash.textContent = "DESTROYED";
    this.lap = 1;
    this.bestLap = Infinity;
    this.hideAnimalHit();
    this.pauseTotal = 0;
    this.pauseBegan = 0;
    this.raceStart = 0;
    this.lapStart = 0;
    this.crossedOnce = true;
    this.gates.reset();
    this.input.clearDriveKeys();
    this.el.lap.innerHTML = `1<span>/${TOTAL_LAPS}</span>`;
    this.el.best.textContent = "--:--.---";
    this.el.time.textContent = formatTime(0);
    this.el.gear.textContent = "1";
    this.snapOnlineStartingGrid();
    this.snapCamera();
    this.audio.unmute();
    this.beginCountdown();
    this.syncTouchControls();
    this.syncMuteBtn();
    this.showToast("Everyone is on fire — restarting");
  }

  private spawnExplodeFx() {
    this.clearExplodeParticles();
    const origin = this.player.state.position;
    const colors = [0xff6a2e, 0xffc857, 0xff3b2e, 0xffeeaa, 0x888888];
    const count = effectsParticleCount(this.effectsLevel);
    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: colors[i % colors.length]!,
        transparent: true,
        opacity: 1,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(this._explodeGeo, mat);
      mesh.position.set(
        origin.x + (Math.random() - 0.5) * 1.2,
        0.6 + Math.random() * 0.8,
        origin.z + (Math.random() - 0.5) * 1.2,
      );
      const speed = 8 + Math.random() * 14;
      const vel = new THREE.Vector3(
        (Math.random() - 0.5) * speed,
        4 + Math.random() * 10,
        (Math.random() - 0.5) * speed,
      );
      this.scene.add(mesh);
      this.explodeParts.push({ mesh, vel, life: 0.55 + Math.random() * 0.55 });
    }
    if (this.explodeFlashLight) {
      this.explodeFlashLight.position.set(origin.x, 2.2, origin.z);
      this.explodeFlashLight.intensity =
        this.effectsLevel === "low" ? 0 : effectsFlashIntensity(this.effectsLevel);
    }
  }

  private updateExplode(dt: number) {
    for (let i = this.explodeParts.length - 1; i >= 0; i--) {
      const p = this.explodeParts[i]!;
      p.life -= dt;
      p.vel.y -= 18 * dt;
      p.mesh.position.addScaledVector(p.vel, dt);
      p.mesh.rotation.x += dt * 6;
      p.mesh.rotation.z += dt * 4;
      const mat = p.mesh.material as THREE.MeshBasicMaterial;
      mat.opacity = Math.max(0, p.life * 1.6);
      if (p.life <= 0) {
        this.scene.remove(p.mesh);
        mat.dispose();
        this.explodeParts.splice(i, 1);
      }
    }
    if (this.explodeFlashLight && this.explodeFlashLight.intensity > 0) {
      this.explodeFlashLight.intensity = Math.max(0, this.explodeFlashLight.intensity - dt * 10);
    }
  }

  private clearExplodeParticles() {
    for (const p of this.explodeParts) {
      this.scene.remove(p.mesh);
      (p.mesh.material as THREE.MeshBasicMaterial).dispose();
    }
    this.explodeParts.length = 0;
    if (this.explodeFlashLight) this.explodeFlashLight.intensity = 0;
  }

  /** @param restoreCar show player mesh again (race restart / home). */
  private clearExplode(restoreCar: boolean) {
    this.clearExplodeParticles();
    this.el.explodeFlash.classList.add("hidden");
    this.exploding = false;
    this.explodeRestartAt = 0;
    if (restoreCar && this.player) {
      this.player.mesh.visible = true;
    }
  }

  /** 0.42 → 1.0 power in the first seconds after GO — cars work through the gears. */
  private launchPower() {
    if (this.raceStart <= 0) return LAUNCH_MIN_POWER;
    const t = (this.raceNow() - this.raceStart) / 1000;
    return Math.min(1, LAUNCH_MIN_POWER + (1 - LAUNCH_MIN_POWER) * (t / LAUNCH_RAMP_S));
  }

  /** Dev dashboard GOD MODE toggle — AI power boost (+ city speed), locally only. */
  private toggleGodMode() {
    this.godMode = !this.godMode;
    const btn = document.getElementById("dev-god-btn");
    if (btn) {
      btn.textContent = `GOD MODE: ${this.godMode ? "ON" : "OFF"}`;
      btn.classList.toggle("is-active", this.godMode);
    }
    this.showToast(
      this.godMode
        ? this.trackId === CITY_TRACK_ID
          ? "GOD MODE — city speed + rivals"
          : "GOD MODE — rivals unchained"
        : "GOD MODE OFF",
    );
  }

  /** Collision radius per vehicle kind — bikes are far narrower than cars. */
  private vehicleRadius(v: Vehicle): number {
    return v.mesh.userData.kind === "bike" ? 1.1 : 1.7;
  }

  /** Solid car bodies — separate overlap (capped per frame) and cancel only
   *  the closing velocity along the contact normal. No bounce, no fling. */
  private resolveCollisions() {
    const all = this.fillPack();
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        this.bumpVehicles(all[i]!, all[j]!);
      }
    }
  }

  private resolveRemoteCollisions() {
    const maxSep = 0.5;
    for (const remote of this.remotes.values()) {
      if (this.track.heightAt) {
        const dy = Math.abs((this.player.state.position.y || 0) - (remote.mesh.position.y || 0));
        if (dy > 1.25) continue;
      }
      const dx = remote.mesh.position.x - this.player.state.position.x;
      const dz = remote.mesh.position.z - this.player.state.position.z;
      const dist = Math.hypot(dx, dz);
      const min = (remote.kind === "bike" ? 1.1 : 1.7) + this.vehicleRadius(this.player);
      if (dist >= min || dist < 0.001) continue;
      const nx = dx / dist;
      const nz = dz / dist;
      // Local player only — remotes are remote-authoritative for their own pose
      const sep = Math.min(min - dist, maxSep);
      this.player.state.position.x -= nx * sep;
      this.player.state.position.z -= nz * sep;
      const s = this.player.state;
      const into = Math.sin(s.heading) * nx + Math.cos(s.heading) * nz;
      // Scrub only the component driving into the other car (wall-style)
      if (s.speed * into > 0) s.speed *= 1 - into * into;
      this.player.syncCollision();
    }
  }

  private bumpVehicles(a: Vehicle, b: Vehicle) {
    // Yard Drift underpass: skip collisions when cars are on different grades.
    if (this.track.heightAt) {
      const dy = Math.abs((a.state.position.y || 0) - (b.state.position.y || 0));
      if (dy > 1.25) return;
    }
    const dx = b.state.position.x - a.state.position.x;
    const dz = b.state.position.z - a.state.position.z;
    const dist = Math.hypot(dx, dz);
    const min = this.vehicleRadius(a) + this.vehicleRadius(b);
    if (dist >= min || dist < 0.001) return;

    const nx = dx / dist;
    const nz = dz / dist;
    // Separate overlap symmetrically, capped so a deep overlap can never
    // launch a car across the map in a single frame
    const push = Math.min(min - dist, 0.5) * 0.5;
    a.state.position.x -= nx * push;
    a.state.position.z -= nz * push;
    b.state.position.x += nx * push;
    b.state.position.z += nz * push;

    const va = a.state.speed;
    const vb = b.state.speed;
    const aIn = Math.sin(a.state.heading) * nx + Math.cos(a.state.heading) * nz;
    const bIn = Math.sin(b.state.heading) * nx + Math.cos(b.state.heading) * nz;
    const pA = va * aIn; // a's velocity toward b
    const pB = -vb * bIn; // b's velocity toward a
    const rel = pA + pB; // closing speed along the normal
    if (rel > 0) {
      // Cancel just the closing component, split by contribution — the car
      // driving in loses its closing speed, the other car is never flung
      const total = Math.max(0, pA) + Math.max(0, pB);
      if (total > 1e-4) {
        const shareA = (rel * Math.max(0, pA)) / total;
        const shareB = (rel * Math.max(0, pB)) / total;
        a.state.speed -= shareA * aIn;
        b.state.speed += shareB * bIn;
      }
    }
    a.syncCollision();
    b.syncCollision();
  }

  private raceProgress(v: Vehicle) {
    return this.projectSticky(v, v.state.position).t;
  }

  private trackAlign(heading: number, tangent: THREE.Vector3) {
    return Math.sin(heading) * tangent.x + Math.cos(heading) * tangent.z;
  }

  private updateWrongWay(align: number, speed: number) {
    // Bird scout never shows WRONG WAY — you're free-flying, not racing the line.
    if (this.player?.mesh.userData.kind === "bird") {
      this.el.wrongWay.classList.add("hidden");
      return;
    }
    // Wrong way when moving meaningfully against race direction
    const wrong = Math.abs(speed) > 4 && align < -0.25;
    this.el.wrongWay.classList.toggle("hidden", !wrong);
  }

  /** Invisible wall at the ground AABB — stops the bird before empty sky. */
  private clampBirdToWorld() {
    const b = this.track.worldBounds;
    if (!b || !this.player) return;
    const p = this.player.state.position;
    // Slight inset so the camera doesn't hang over the void.
    const inset = 2;
    const minX = b.minX + inset;
    const maxX = b.maxX - inset;
    const minZ = b.minZ + inset;
    const maxZ = b.maxZ - inset;
    let hit = false;
    if (p.x < minX) {
      p.x = minX;
      hit = true;
    } else if (p.x > maxX) {
      p.x = maxX;
      hit = true;
    }
    if (p.z < minZ) {
      p.z = minZ;
      hit = true;
    } else if (p.z > maxZ) {
      p.z = maxZ;
      hit = true;
    }
    if (hit) {
      this.player.state.speed = 0;
      this.player.syncCollision();
    }
  }

  private updateLaps() {
    // keepOnTrack() already projected the player this frame. Reuse that t and
    // sample only the tangent instead of repeating the 48-sample nearest search.
    const t =
      this.stickyT.get(this.player) ??
      this.projectSticky(this.player, this.player.state.position).t;
    const tangent = this.track.path.getTangentAt(t, this._lapTangent).normalize();
    const speed = this.player.state.speed;
    const align = this.trackAlign(this.player.state.heading, tangent);
    // Travel direction along the path (reverse gear / negative speed flips)
    const travelAlign = speed >= 0 ? align : -align;

    this.updateWrongWay(travelAlign, speed);
    this.gates.update(this.lastT, t);

    // Forward wrap across start/finish only
    const wrappedForward = this.lastT > 0.78 && t < 0.22 && travelAlign > 0.2;
    // Backward wrap — ignore for scoring, still update lastT below
    const wrappedBackward = this.lastT < 0.22 && t > 0.78 && travelAlign < -0.15;

    // Sector boundaries crossed this frame (plain forward motion, no line wrap)
    if (
      !wrappedForward &&
      !wrappedBackward &&
      travelAlign > 0.2 &&
      this.lapStart > 0 &&
      this.sectorIdx < SECTOR_T.length &&
      this.lastT < SECTOR_T[this.sectorIdx] &&
      t >= SECTOR_T[this.sectorIdx]
    ) {
      this.closeSector(this.raceNow());
    }

    if (wrappedForward && !wrappedBackward && this.gates.readyForFinish) {
      const now = this.raceNow();
      const lapTime = now - this.lapStart;
      // Ignore jitter / spawn-line false positives
      if (this.crossedOnce && lapTime > 8000) {
        // The finish line closes the last sector of the lap
        if (this.lapStart > 0) this.closeSector(now);
        this.sectorIdx = 0;
        if (lapTime < this.bestLap) {
          this.bestLap = lapTime;
          this.el.best.textContent = formatTime(this.bestLap);
        }
        this.lapStart = now;
        this.lap += 1;
        this.gates.reset();
        if (this.practice) {
          // Practice: time laps forever — never finish the session
          this.el.lap.textContent = String(this.lap);
        } else if (this.lap > TOTAL_LAPS) {
          this.finishRace();
        } else {
          this.el.lap.innerHTML = `${this.lap}<span>/${TOTAL_LAPS}</span>`;
          if (this.lap === TOTAL_LAPS) this.showFinalLapFlash();
        }
      } else if (!this.crossedOnce) {
        this.crossedOnce = true;
        this.lapStart = now;
        this.gates.reset();
      }
    }

    this.lastT = t;
  }

  private finalLapFlashUntil = 0;

  private showFinalLapFlash() {
    const el = document.getElementById("final-lap-flash");
    if (!el) return;
    el.classList.remove("hidden");
    el.style.animation = "none";
    void el.offsetWidth;
    el.style.animation = "";
    this.finalLapFlashUntil = performance.now() + 2200;
  }

  private updateFinalLapFlash() {
    if (this.finalLapFlashUntil > 0 && performance.now() >= this.finalLapFlashUntil) {
      this.finalLapFlashUntil = 0;
      document.getElementById("final-lap-flash")?.classList.add("hidden");
    }
  }

  /** Static label so screen readers get a stable string. */
  private formatDelta(ms: number): string {
    const sign = ms <= 0 ? "-" : "+";
    return `${sign}${Math.abs(ms / 1000).toFixed(1)}`;
  }

  /** Live delta vs best-ever sectors (shown once the lap's first sector is done). */
  private updateDelta(_clockMs: number) {
    const d = this.el.delta;
    if (
      !this.running ||
      this.finished ||
      this.gridHeld ||
      this.lapStart === 0 ||
      !this.sectorRef ||
      this.sectorIdx === 0
    ) {
      if (d.textContent !== "") d.textContent = "";
      return;
    }
    // Delta needs a real reference for every completed sector — the very
    // first recorded lap has none yet (entries still Infinity).
    let refElapsed = 0;
    for (let i = 0; i < this.sectorIdx; i++) {
      const best = this.sectorRef[i] ?? Infinity;
      if (!Number.isFinite(best)) {
        if (d.textContent !== "") d.textContent = "";
        return;
      }
      refElapsed += best;
    }
    const delta = this.raceNow() - this.lapStart - refElapsed;
    d.textContent = this.formatDelta(delta);
    d.classList.toggle("gain", delta <= 0);
    d.classList.toggle("loss", delta > 0);
  }

  private sectorStorageKey(): string {
    const kind = this.player?.mesh.userData.kind ?? "car";
    return `${SECTOR_STORAGE_PREFIX}${this.trackId}.${kind}`;
  }

  /** null = no stored lap → no reference yet (first lap hides delta/flash rates). */
  private loadSectorRef(): number[] | null {
    try {
      const raw = localStorage.getItem(this.sectorStorageKey());
      if (!raw) return null;
      const arr = JSON.parse(raw);
      if (
        Array.isArray(arr) &&
        arr.length === SECTOR_T.length + 1 &&
        arr.every((n) => typeof n === "number" && n > 0)
      ) {
        return arr;
      }
    } catch {
      /* corrupt storage → start fresh */
    }
    return null;
  }

  private saveSectorRef(ref: number[]) {
    try {
      localStorage.setItem(this.sectorStorageKey(), JSON.stringify(ref));
    } catch {
      /* storage full/blocked — PB kept for the session anyway */
    }
  }

  /**
   * Close the current sector: compare against the best-ever reference and fold
   * a PB into the reference + storage. Called on each boundary cross AND on
   * the finish-line wrap (closing the last sector).
   */
  private closeSector(now: number) {
    let needsSave = false;
    if (this.sectorRef == null) {
      // First recorded lap → build the reference one sector at a time
      this.sectorRef = new Array(SECTOR_T.length + 1).fill(Infinity);
    }
    if (this.sectorStartMs > 0) {
      const idx = this.sectorIdx;
      const sectorTime = now - this.sectorStartMs;
      // Sanity: plausibility guard like the lap filter (ignore stalled laps)
      if (sectorTime > 1000 && sectorTime < 900_000) {
        const prevBest = this.sectorRef[idx];
        if (sectorTime < prevBest) {
          this.sectorRef[idx] = sectorTime;
          needsSave = true;
        }
      }
    }
    if (needsSave) this.saveSectorRef(this.sectorRef);
    this.sectorIdx += 1;
    this.sectorStartMs = now;
  }

  private resetMapVote() {
    if (this.mapVoteTimer) window.clearInterval(this.mapVoteTimer);
    this.mapVoteOptions = [];
    this.mapVoteTrackId = "";
    this.mapVoteEndsAt = 0;
    this.mapVoteReceived = 0;
    this.mapVoteTotal = 0;
    this.mapVoteTimer = 0;
    this.el.mpMapVote.classList.add("hidden");
    this.el.mpMapVoteGrid.replaceChildren();
    this.el.restartBtn.classList.remove("hidden");
  }

  private showMapVote(trackOptions: string[], voteEndsAt: number) {
    this.mapVoteOptions = trackOptions
      .filter((id, index) => index < 6 && TRACKS.some((track) => track.id === id));
    this.mapVoteTrackId = "";
    this.mapVoteEndsAt = voteEndsAt;
    this.mapVoteReceived = 0;
    this.mapVoteTotal = this.remotes.size + 1;
    if (!this.online || this.mapVoteOptions.length === 0) {
      this.resetMapVote();
      return;
    }

    this.el.restartBtn.classList.add("hidden");
    this.el.mpMapVote.classList.remove("hidden");
    this.el.mpMapVoteGrid.replaceChildren();

    this.mapVoteOptions.forEach((trackId, index) => {
      const track = getTrackDef(trackId);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "map-thumb mp-vote-option";
      button.dataset.trackId = trackId;
      button.setAttribute("role", "option");
      button.setAttribute("aria-label", `${index + 1}: ${track.name}`);
      button.setAttribute("aria-selected", "false");

      const canvas = document.createElement("canvas");
      const key = document.createElement("span");
      const count = document.createElement("span");
      key.className = "mp-vote-key";
      key.textContent = String(index + 1);
      count.className = "mp-vote-count";
      count.textContent = "0";
      button.append(canvas, key, count);
      button.onclick = () => this.castMapVote(trackId);
      this.el.mpMapVoteGrid.appendChild(button);
      requestAnimationFrame(() => drawTrackPreview(canvas, trackId));
    });
    this.renderMapVoteStatus();
    this.mapVoteTimer = window.setInterval(() => this.renderMapVoteStatus(), 250);
  }

  private castMapVote(trackId: string) {
    if (this.mapVoteTrackId || !this.mapVoteOptions.includes(trackId)) return;
    this.mapVoteTrackId = trackId;
    this.net.voteForTrack(trackId);
    for (const button of this.el.mpMapVoteGrid.querySelectorAll<HTMLButtonElement>(
      ".mp-vote-option",
    )) {
      const selected = button.dataset.trackId === trackId;
      button.disabled = true;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-selected", selected ? "true" : "false");
    }
    this.renderMapVoteStatus();
  }

  private updateMapVote(votes: Record<string, number>, received: number, total: number) {
    this.mapVoteReceived = received;
    this.mapVoteTotal = total;
    for (const button of this.el.mpMapVoteGrid.querySelectorAll<HTMLElement>(
      ".mp-vote-option",
    )) {
      const trackId = button.dataset.trackId || "";
      const count = button.querySelector(".mp-vote-count");
      if (count) count.textContent = String(votes[trackId] ?? 0);
    }
    this.renderMapVoteStatus();
  }

  private renderMapVoteStatus() {
    const seconds = Math.max(0, Math.ceil((this.mapVoteEndsAt - Date.now()) / 1000));
    const tally = `${this.mapVoteReceived}/${this.mapVoteTotal} voted`;
    this.el.mpMapVoteStatus.textContent = this.mapVoteTrackId
      ? `${seconds}s · ${tally} · Vote locked: ${getTrackDef(this.mapVoteTrackId).name}`
      : `${seconds}s · ${tally} · Press 1–6`;
  }

  private showMapVoteResult(trackId: string) {
    if (this.mapVoteTimer) window.clearInterval(this.mapVoteTimer);
    this.mapVoteTimer = 0;
    const track = getTrackDef(trackId);
    for (const button of this.el.mpMapVoteGrid.querySelectorAll<HTMLButtonElement>(
      ".mp-vote-option",
    )) {
      const selected = button.dataset.trackId === trackId;
      button.disabled = true;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-selected", selected ? "true" : "false");
    }
    this.el.mpMapVoteStatus.textContent = `${track.name} wins · next race starting…`;
  }

  private applyOnlineResult(winnerId: string, winnerName: string) {
    const field = this.remotes.size + 1;
    const won = winnerId === this.net.id;
    const place = won ? 1 : Math.max(2, this.playerFinishPlace());
    this.el.finalPlace.textContent = `${Math.min(place, field)}/${field}`;
    if (won) {
      this.el.finishEyebrow.textContent = "RACE WINNER";
      this.el.finishTitle.textContent = "YOU WIN";
    } else {
      this.el.finishEyebrow.textContent = `${winnerName} WINS`;
      this.el.finishTitle.textContent = "YOU LOST";
    }
  }

  /**
   * Event Mode finish UI: Race winner gets the pot checkout; Battle lets anyone
   * with a claimable share claim. Idempotent across local finish + raceResult.
   */
  private applyEventResult(winnerId: string) {
    const eventRoom = this.net.event;
    if (!this.online || !eventRoom) return;
    const isBattle = eventRoom.mode === "battle";
    const myId = this.net.id;
    const claimable = Math.max(
      0,
      Math.round(eventRoom.battleClaimable?.[myId] ?? eventRoom.battleEarnings?.[myId] ?? 0),
    );
    const alreadyClaimed = !!eventRoom.battleClaimedIds?.includes(myId);
    const canClaim = isBattle ? claimable > 0 && !alreadyClaimed : winnerId === myId;
    document.getElementById("event-checkout")?.classList.toggle("hidden", !canClaim);
    const lost = document.getElementById("event-lost-note");
    if (lost) {
      if (isBattle) {
        lost.textContent =
          claimable > 0
            ? alreadyClaimed
              ? "Share claimed"
              : ""
            : "No cubes collected — uncollected sats go to the developer";
        lost.classList.toggle("hidden", canClaim);
      } else {
        lost.textContent = "Winner takes the pot";
        lost.classList.toggle("hidden", canClaim);
      }
    }
    this.el.restartBtn.classList.add("hidden");
    if (canClaim) this.setupEventCheckout(eventRoom);
  }

  private setupBattleCubes(cubes?: BattleCubeWire[]) {
    this.clearBattleCubes();
    this.battlePickupPending.clear();
    this.battlePrevValid = false;
    const block = document.getElementById("battle-earnings-block");
    const earnEl = document.getElementById("battle-earnings");
    if (!cubes?.length) {
      block?.classList.add("hidden");
      return;
    }
    this.battleCubes = spawnBattleCubeMeshes(this.scene, cubes);
    if (earnEl) earnEl.textContent = "0";
    block?.classList.remove("hidden");
  }

  private clearBattleCubes() {
    disposeBattleCubes(this.scene, this.battleCubes);
    this.battleCubes = [];
    this.battlePickupPending.clear();
    this.battlePrevValid = false;
    this.clearBattleRoulette();
    document.getElementById("battle-earnings-block")?.classList.add("hidden");
  }

  private onBattleCubeTaken(info: {
    cubeId: number;
    byId: string;
    byName: string;
    sats: number;
    earnings: number;
    battleEarnings: Record<string, number>;
  }) {
    const cube = this.battleCubes.find((c) => c.id === info.cubeId);
    if (cube && !cube.taken) {
      cube.taken = true;
      cube.mesh.visible = false;
    }
    this.battlePickupPending.delete(info.cubeId);
    if (info.byId === this.net.id) {
      // Roulette cycles decoys then locks info.sats — the cube’s real pot share.
      this.startBattleRoulette(info.sats, info.earnings);
    } else if (this.online && !this.finished) {
      this.showToast(`${info.byName} +${info.sats} sats`);
    }
  }

  /** Server respawned a wrecked racer's haul as new item cubes. */
  private onBattleCubesDropped(info: {
    fromId: string;
    fromName: string;
    haulSats: number;
    cubes: BattleCubeWire[];
    battleEarnings: Record<string, number>;
  }) {
    if (!info.cubes?.length) return;
    // Append — do not clear existing untaken cubes on the map.
    const spawned = spawnBattleCubeMeshes(this.scene, info.cubes);
    this.battleCubes.push(...spawned);
    document.getElementById("battle-earnings-block")?.classList.remove("hidden");
    if (info.fromId === this.net.id) {
      this.clearBattleRoulette();
      const earnEl = document.getElementById("battle-earnings");
      if (earnEl) earnEl.textContent = "0";
    } else if (this.online && !this.finished) {
      this.showToast(`${info.fromName} dropped ${info.haulSats} sats`);
    }
  }

  /**
   * Mario Kart–style item roulette (top-left).
   * Visual only: cycles plausible sat amounts, then locks the awarded cube value.
   * Pot accounting stays exact — locked value is always the cube’s share from the
   * server layout (sum of all cube sats = event pot).
   */
  private startBattleRoulette(award: number, earningsAfter: number) {
    const pool = new Set<number>();
    for (const c of this.battleCubes) {
      if (c.sats > 0) pool.add(c.sats);
    }
    // Decoys: other cube shares + a few nearby amounts so the spin feels random.
    const base = [...pool];
    if (!base.length) base.push(award);
    for (const v of base) {
      pool.add(Math.max(1, Math.round(v * 0.5)));
      pool.add(Math.max(1, Math.round(v * 1.5)));
      pool.add(Math.max(1, v + 1));
    }
    pool.add(award);
    const options = [...pool].sort((a, b) => a - b);
    const now = performance.now();
    this.battleRoulette = {
      award,
      earningsAfter,
      options,
      startMs: now,
      lockAtMs: now + 1100 + Math.random() * 350,
      locked: false,
    };
    const el = document.getElementById("battle-roulette");
    const val = document.getElementById("battle-roulette-value");
    if (val) val.textContent = String(options[0] ?? award);
    el?.classList.remove("hidden", "is-locked");
    el?.classList.add("is-spinning");
    el?.setAttribute("aria-hidden", "false");
  }

  private clearBattleRoulette() {
    this.battleRoulette = null;
    const el = document.getElementById("battle-roulette");
    el?.classList.add("hidden");
    el?.classList.remove("is-spinning", "is-locked");
    el?.setAttribute("aria-hidden", "true");
    const val = document.getElementById("battle-roulette-value");
    if (val) val.textContent = "—";
  }

  private tickBattleRoulette(nowMs: number) {
    const r = this.battleRoulette;
    if (!r) return;
    const val = document.getElementById("battle-roulette-value");
    const el = document.getElementById("battle-roulette");
    if (!r.locked) {
      if (nowMs >= r.lockAtMs) {
        r.locked = true;
        if (val) val.textContent = String(r.award);
        el?.classList.remove("is-spinning");
        el?.classList.add("is-locked");
        const earnEl = document.getElementById("battle-earnings");
        if (earnEl) earnEl.textContent = String(r.earningsAfter);
        // Hold the locked readout briefly, then tuck it away.
        window.setTimeout(() => {
          if (this.battleRoulette === r) this.clearBattleRoulette();
        }, 900);
        return;
      }
      // Ease from fast ticks → slower as lock approaches (roulette feel).
      const t = Math.min(1, (nowMs - r.startMs) / Math.max(1, r.lockAtMs - r.startMs));
      const tickMs = 40 + t * t * 160;
      const idx = Math.floor(nowMs / tickMs) % r.options.length;
      if (val) val.textContent = String(r.options[idx] ?? r.award);
    }
  }

  private tickBattleCubes(nowSec: number) {
    if (!this.battleCubes.length || this.finished) {
      this.tickBattleRoulette(performance.now());
      this.battlePrevValid = false;
      return;
    }
    // Keep boxes bobbing even when you're wrecked (dropped haul still visible).
    animateBattleCubes(this.battleCubes, nowSec);
    this.tickBattleRoulette(performance.now());
    if (this.onlineWrecked || !this.online || !this.net.event || this.net.event.mode !== "battle") {
      this.battlePrevValid = false;
      return;
    }

    const px = this.player.state.position.x;
    const pz = this.player.state.position.z;
    // Client pad: modest car/box extent so driving into a box scoops reliably.
    // Server uses BATTLE_PICKUP_RADIUS alone (stricter).
    const hitR = BATTLE_PICKUP_RADIUS + BATTLE_PICKUP_CLIENT_PAD;
    const hitR2 = hitR * hitR;
    const nowMs = performance.now();
    // Retry interval when the server silently rejects (stale pose) — don't spam.
    const RETRY_MS = 180;

    for (const c of this.battleCubes) {
      if (c.taken) continue;
      const nearPoint = (c.x - px) * (c.x - px) + (c.z - pz) * (c.z - pz) <= hitR2;
      const nearSweep =
        this.battlePrevValid &&
        distSqPointToSegmentXZ(c.x, c.z, this.battlePrevX, this.battlePrevZ, px, pz) <= hitR2;
      if (!nearPoint && !nearSweep) continue;

      const last = this.battlePickupPending.get(c.id);
      if (last != null && nowMs - last < RETRY_MS) continue;
      this.battlePickupPending.set(c.id, nowMs);
      this.net.pickupCube(c.id, px, pz);
    }

    this.battlePrevX = px;
    this.battlePrevZ = pz;
    this.battlePrevValid = true;
  }

  private finishRace(result?: {
    winnerId: string;
    winnerName: string;
    officialTimeMs: number;
    trackOptions: string[];
    voteEndsAt: number;
  }) {
    // DEV live watch — toast the winner, keep chase-cam until Esc.
    if (this.roomSpectating) {
      if (result?.winnerName) this.showToast(`${result.winnerName} wins`);
      return;
    }

    // Already finished locally (crossed line or deferred) — apply server result.
    if (this.finished) {
      if (this.online && result) {
        this.presentOnlineFinish(result);
      }
      return;
    }

    // Multiplayer local finish: keep the session live, spectate, wait for raceResult.
    if (this.online && !result) {
      this.finished = true;
      this.onlineFinishPending = true;
      this.paused = false;
      this.clearCountdown();
      this.pendingFinishMs = this.raceNow() - this.raceStart;
      this.commitGhostIfBest(this.pendingFinishMs);
      this.net.reportFinish(this.pendingFinishMs, this.bestLap);
      this.el.wrongWay.classList.add("hidden");
      this.el.delta.textContent = "";
      this.enterSpectate();
      if (!this.spectating) {
        this.showToast("Finished — waiting for results");
      }
      return;
    }

    this.finished = true;
    this.onlineFinishPending = false;
    this.running = false;
    this.paused = false;
    this.stopSpectate();
    this.clearCountdown();
    this.clearExplode(true);
    this.clearOnlineWreck();
    // Stop cube pickups; leave meshes until home so the finish screen stays calm.
    this.battlePickupPending.clear();
    this.battlePrevValid = false;
    for (const c of this.battleCubes) c.taken = true;
    this.audio.mute();
    this.audio.stopRaceAudio();
    this.el.wrongWay.classList.add("hidden");
    this.el.explodeFlash.classList.add("hidden");
    this.hideAnimalHit();
    this.el.pause.classList.add("hidden");
    this.el.pauseBtn.classList.add("hidden");
    this.el.minimap.classList.add("hidden");
    this.syncTouchControls();
    this.syncMuteBtn();
    if (this.pendingFinishMs <= 0) {
      this.pendingFinishMs = this.raceNow() - this.raceStart;
    }
    this.commitGhostIfBest(this.pendingFinishMs);
    this.showFinishOverlay(result);
  }

  /** raceResult arrived (or finish UI after deferred local finish). */
  private presentOnlineFinish(result: {
    winnerId: string;
    winnerName: string;
    officialTimeMs: number;
    trackOptions: string[];
    voteEndsAt: number;
  }) {
    const deferred = this.onlineFinishPending || this.el.finish.classList.contains("hidden");
    this.onlineFinishPending = false;
    this.stopSpectate();
    this.running = false;
    this.paused = false;
    this.clearCountdown();
    this.clearExplode(true);
    this.clearOnlineWreck();
    this.battlePickupPending.clear();
    this.battlePrevValid = false;
    for (const c of this.battleCubes) c.taken = true;
    this.audio.mute();
    this.audio.stopRaceAudio();
    this.el.wrongWay.classList.add("hidden");
    this.el.explodeFlash.classList.add("hidden");
    this.hideAnimalHit();
    this.el.pause.classList.add("hidden");
    this.el.pauseBtn.classList.add("hidden");
    this.el.minimap.classList.add("hidden");
    this.syncTouchControls();
    this.syncMuteBtn();
    if (this.pendingFinishMs <= 0) {
      this.pendingFinishMs =
        result.winnerId === this.net.id
          ? result.officialTimeMs
          : this.raceNow() - this.raceStart;
    }
    if (deferred) {
      this.showFinishOverlay(result);
    } else {
      this.applyOnlineResult(result.winnerId, result.winnerName);
      this.showMapVote(result.trackOptions, result.voteEndsAt);
      this.applyEventResult(result.winnerId);
    }
  }

  private showFinishOverlay(result?: {
    winnerId: string;
    winnerName: string;
    officialTimeMs: number;
    trackOptions: string[];
    voteEndsAt: number;
  }) {
    this.el.finalTime.textContent = formatTime(this.pendingFinishMs);
    this.el.finalBest.textContent = formatTime(this.bestLap);
    this.el.nameEntry.classList.add("hidden");
    this.el.driverName.value = "";

    const place = this.playerFinishPlace();
    const field = this.online
      ? this.remotes.size + 1
      : this.solo
        ? 1
        : this.rivals.length + 1;
    this.el.finalPlace.textContent = `${place}/${field}`;
    if (this.online && result) {
      this.applyOnlineResult(result.winnerId, result.winnerName);
      this.showMapVote(result.trackOptions, result.voteEndsAt);
    } else if (place === 1) {
      this.el.finishEyebrow.textContent = "RACE WINNER";
      this.el.finishTitle.textContent = "YOU WIN";
    } else {
      this.el.finishEyebrow.textContent = "RACE COMPLETE";
      this.el.finishTitle.textContent = `P${place}`;
    }

    // Accomplishment pill — podium only (personal-record pills removed by request).
    const callouts = document.getElementById("finish-callouts");
    if (callouts) {
      const show = place <= 3;
      callouts.innerHTML = show ? `<span class="finish-callout is-podium">PODIUM FINISH</span>` : "";
      callouts.classList.toggle("hidden", !show);
    }

    // Event Mode: winner gets the pot checkout; everyone else sees "winner takes the pot".
    if (this.online && this.net.event) {
      if (result) {
        this.applyEventResult(result.winnerId);
      } else {
        // Local finish before the server's raceResult — one race per event, no restart.
        this.el.restartBtn.classList.add("hidden");
      }
    } else {
      document.getElementById("event-checkout")?.classList.add("hidden");
      document.getElementById("event-lost-note")?.classList.add("hidden");
    }

    this.el.finish.classList.remove("hidden");
    // Any finished race can qualify for the verified board — sign-in is offered at save time.
    const wonOnline = !this.online || !result || result.winnerId === this.net.id;
    if (wonOnline) void this.checkLeaderboardQualify();
  }

  /**
   * Place when the player completes TOTAL_LAPS.
   * Offline: 1 + AI that already finished 3 laps. Online: live progress rank.
   */
  private playerFinishPlace(): number {
    if (this.online) {
      const playerProgress = this.lap - 1 + this.raceProgress(this.player);
      let place = 1;
      for (const remote of this.remotes.values()) {
        if (remote.wrecked || this.wreckedIds.has(remote.id)) {
          continue;
        }
        const rt = this.projectSticky(remote, remote.mesh.position).t;
        const rp = (remote.lap ?? 1) - 1 + rt;
        if (rp > playerProgress + 0.002) place += 1;
      }
      return place;
    }
    // Finished AI count as ahead; unfinished pack is behind the player
    if (this.solo) return 1;
    return 1 + this.rivals.filter((r) => r.raceDone).length;
  }

  private async checkLeaderboardQualify() {
    const qualifies = await wouldQualify(this.pendingFinishMs, this.trackId);
    if (!qualifies) return;
    this.el.nameEntry.classList.remove("hidden");
    this.renderNameEntryState();
  }

  /** Configure the finish-screen save row for the current Nostr session state. */
  private renderNameEntryState() {
    const session = getSession();
    const label = document.getElementById("name-entry-label");
    const saveBtn = document.getElementById("submit-score-btn");
    const loginBtn = document.getElementById("nostr-save-login-btn");
    this.el.driverName.classList.toggle("hidden", !session);
    saveBtn?.classList.toggle("hidden", !session);
    loginBtn?.classList.toggle("hidden", !!session);
    if (label) {
      label.textContent = session
        ? "Top 10 time — saved with your Nostr signature"
        : "Top 10 time — sign in with Nostr to save it verified";
    }
    if (session) {
      if (!this.el.driverName.value.trim()) {
        const baseName = this.nostrDisplayName() ?? getLocalDriverName() ?? "";
        this.el.driverName.value = baseName;
        // Upgrade to the real username once the profile lands (unless the user typed).
        void this.nostrDisplayNameAsync().then((nostrName) => {
          if (nostrName && this.el.driverName.value === baseName) {
            this.el.driverName.value = nostrName;
          }
        });
      }
      this.el.driverName.focus();
    }
  }

  private updateHud() {
    const hudNow = performance.now();
    if (hudNow - this.lastHudAt < 50) return;
    this.lastHudAt = hudNow;
    this.el.speed.textContent = String(Math.round(this.player.kmh));
    this.el.gear.textContent = this.player.gearLabel;
    this.updateTachometer();
    // Practice: current lap clock; race: total race time — frozen at 0 during grid hold
    const clockMs =
      this.gridHeld || this.raceStart === 0
        ? 0
        : this.practice
          ? this.raceNow() - this.lapStart
          : this.raceNow() - this.raceStart;
    this.el.time.textContent = formatTime(clockMs);
    this.updateFinalLapFlash();
    this.updateDelta(clockMs);
    this.updateAnimalHit();
    // Under load, skip the canvas minimap redraw (HUD text still updates).
    if (!this.perfThrottle) this.updateMinimap();

    if (this.el.position) {
      // Finished AI sit at race distance; otherwise laps + track fraction.
      // Player: completed laps = lap - 1.
      if (this.solo) {
        this.el.position.textContent = "1/1";
      } else {
        const playerT =
          this.stickyT.get(this.player) ?? this.raceProgress(this.player);
        const playerProgress = this.lap - 1 + playerT;
        let place = 1;
        if (this.online) {
          let total = 1;
          for (const remote of this.remotes.values()) {
            if (remote.wrecked || this.wreckedIds.has(remote.id)) {
              continue;
            }
            total += 1;
            const rt = this.projectSticky(remote, remote.mesh.position).t;
            const rp = (remote.lap ?? 1) - 1 + rt;
            if (rp > playerProgress + 0.002) place += 1;
          }
          this.el.position.textContent = `${place}/${total}`;
        } else {
          let total = 1;
          for (const r of this.rivals) {
            total += 1;
            const rp = r.raceDone ? TOTAL_LAPS + 0.001 : r.progress;
            if (rp > playerProgress + 0.002) place += 1;
          }
          this.el.position.textContent = `${place}/${total}`;
        }
      }
    }
  }

  /** Needle tracks gear revs; SHIFT only when a higher gear exists (not in 5th). */
  private updateTachometer() {
    const dial = this.el.speedDial;
    if (!dial || !this.player) return;
    const kind = this.player.mesh.userData.kind as string | undefined;
    const hasGears = kind !== "bird";
    dial.classList.toggle("is-no-gears", !hasGears);

    const gear = this.player.state.gear;
    const topGear = gear === 5;
    // Soften the top-end curve so cruise in 5th doesn't sit pegged at redline.
    let rpm = this.player.rpmNorm;
    if (topGear) {
      // Map 0→1 onto 0→~0.88 so top gear can show headroom without a false SHIFT.
      rpm = Math.min(0.92, rpm * 0.88);
    } else if (gear === 4) {
      // Nudge upshift cue a bit earlier in 4th (clearer than waiting for the limiter).
      rpm = Math.min(1.05, rpm * 1.04);
    }

    const fill = this.el.tachFill;
    if (fill) {
      const pct = hasGears ? Math.max(0, Math.min(100, rpm * 100)) : 0;
      fill.setAttribute("stroke-dasharray", `${pct} 100`);
    }
    const needle = this.el.tachNeedle;
    if (needle) {
      const t = hasGears ? Math.max(0, Math.min(1, rpm)) : 0;
      const angle = -90 + t * 180;
      needle.setAttribute("transform", `rotate(${angle} 100 102)`);
    }

    const canUpshift = hasGears && typeof gear === "number" && gear >= 1 && gear < 5;
    dial.classList.toggle("is-top-gear", topGear || !canUpshift);
    dial.classList.toggle("is-hot", canUpshift && rpm >= 0.68 && rpm < 0.8);
    dial.classList.toggle("is-redline", canUpshift && rpm >= 0.8);
  }

  /** Sample live track path into 2D bounds — stays correct if the circuit changes. */
  private ensureMinimapTrack() {
    const path = this.track.path;
    if (this.minimapPath === path && this.minimapPts.length > 0) return;
    this.minimapPath = path;
    const n = 180;
    const pts: { x: number; z: number }[] = [];
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    const scratch = this._pathScratch;
    for (let i = 0; i < n; i++) {
      path.getPointAt(i / n, scratch);
      pts.push({ x: scratch.x, z: scratch.z });
      if (scratch.x < minX) minX = scratch.x;
      if (scratch.x > maxX) maxX = scratch.x;
      if (scratch.z < minZ) minZ = scratch.z;
      if (scratch.z > maxZ) maxZ = scratch.z;
    }
    // Close the loop
    const first = pts[0]!;
    pts.push({ x: first.x, z: first.z });
    this.minimapPts = pts;
    const pad = 8;
    this.minimapBounds = {
      cx: (minX + maxX) * 0.5,
      cz: (minZ + maxZ) * 0.5,
      span: Math.max(maxX - minX, maxZ - minZ, 1) + pad * 2,
    };
  }

  private worldToMinimap(x: number, z: number, w: number, h: number): [number, number] {
    const { cx, cz, span } = this.minimapBounds;
    const inset = 10;
    const scale = (Math.min(w, h) - inset * 2) / span;
    return [w * 0.5 + (x - cx) * scale, h * 0.5 + (z - cz) * scale];
  }

  /** Bottom-left track map: course outline + player + rivals (race & Test Drive). */
  private updateMinimap() {
    const canvas = this.el.minimap;
    if (!canvas) return;
    if (!this.running || (this.finished && !this.onlineFinishPending && !this.spectating)) {
      canvas.classList.add("hidden");
      return;
    }
    canvas.classList.remove("hidden");
    this.ensureMinimapTrack();

    const dpr = Math.min(devicePixelRatio, 2);
    const cssW = canvas.clientWidth || 190;
    const cssH = canvas.clientHeight || 190;
    const w = Math.round(cssW * dpr);
    const h = Math.round(cssH * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    if (!this.minimapCtx) this.minimapCtx = canvas.getContext("2d");
    const ctx = this.minimapCtx;
    if (!ctx) return;

    this.ensureMinimapTrackBitmap(w, h, dpr);
    if (this.minimapTrackCanvas) {
      ctx.drawImage(this.minimapTrackCanvas, 0, 0);
    } else {
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = "rgba(8, 12, 20, 0.55)";
      ctx.fillRect(0, 0, w, h);
    }

    const drawDot = (x: number, z: number, fill: string, r: number) => {
      const [mx, my] = this.worldToMinimap(x, z, w, h);
      ctx.beginPath();
      ctx.arc(mx, my, r * dpr, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
    };

    if (this.online) {
      for (const remote of this.remotes.values()) {
        drawDot(remote.mesh.position.x, remote.mesh.position.z, "#7ec8ff", 3.2);
      }
    } else if (!this.solo) {
      for (let i = 0; i < this.rivals.length; i++) {
        const r = this.rivals[i]!;
        if (r.disabledUntil > 0) continue; // crushed/shot — off the map for now
        const pos = r.vehicle.state.position;
        drawDot(pos.x, pos.z, this._rivalCss[i] ?? "#e23b2e", 3.2);
      }
    }

    // Player on top — bright accent so it reads clearly
    const pp = this.player.state.position;
    drawDot(pp.x, pp.z, "#ffffff", 4.2);
    drawDot(pp.x, pp.z, "#ff3b2e", 2.6);
  }

  /** Bake fill + course stroke once per size; only car dots redraw each frame. */
  private ensureMinimapTrackBitmap(w: number, h: number, dpr: number) {
    const key = `${w}x${h}@${dpr}:${this.minimapPts.length}`;
    if (this.minimapTrackCanvas && this.minimapTrackKey === key) return;
    this.minimapTrackKey = key;
    if (!this.minimapTrackCanvas) this.minimapTrackCanvas = document.createElement("canvas");
    const off = this.minimapTrackCanvas;
    off.width = w;
    off.height = h;
    const ctx = off.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "rgba(8, 12, 20, 0.55)";
    ctx.fillRect(0, 0, w, h);
    ctx.beginPath();
    for (let i = 0; i < this.minimapPts.length; i++) {
      const p = this.minimapPts[i];
      const [mx, my] = this.worldToMinimap(p.x, p.z, w, h);
      if (i === 0) ctx.moveTo(mx, my);
      else ctx.lineTo(mx, my);
    }
    ctx.strokeStyle = "rgba(242, 245, 250, 0.55)";
    ctx.lineWidth = 2 * dpr;
    ctx.lineJoin = "round";
    ctx.stroke();
  }

  private snapCamera() {
    const s = this.player.state;
    const gy = s.position.y;
    this.camPos.set(
      s.position.x - Math.sin(s.heading) * 12,
      4.5 + gy,
      s.position.z - Math.cos(s.heading) * 12,
    );
    this.camLook.set(
      s.position.x + Math.sin(s.heading) * 8,
      1.2 + gy,
      s.position.z + Math.cos(s.heading) * 8,
    );
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
  }

  /**
   * Living remotes for chase-cam spectate (not on fire).
   * DEV room watch includes everyone so you can stick on a chosen racer.
   */
  private spectateCandidates(): RemotePlayer[] {
    const out: RemotePlayer[] = [];
    for (const remote of this.remotes.values()) {
      if (
        !this.roomSpectating &&
        (remote.wrecked || this.wreckedIds.has(remote.id))
      ) {
        continue;
      }
      out.push(remote);
    }
    return out;
  }

  private enterSpectate() {
    if (!this.online) return;
    if ((this.practice || this.solo) && !this.roomSpectating) return;
    const targets = this.spectateCandidates();
    if (targets.length === 0) {
      this.stopSpectate();
      return;
    }
    this.spectating = true;
    this.spectateJumpHeld = false;
    // Prefer the live-feed click target, then keep the current target if still valid.
    const preferred = this.preferredSpectateTargetId;
    if (preferred && targets.some((r) => r.id === preferred)) {
      this.spectateTargetId = preferred;
    } else if (!targets.some((r) => r.id === this.spectateTargetId)) {
      this.spectateTargetId = targets[0]!.id;
    }
    this.refreshSpectateHud();
    this.el.spectateHud.classList.remove("hidden");
    this.snapSpectateCamera();
  }

  /** Soft exit — back to own car camera; race still over for this player. */
  private exitSpectate() {
    if (!this.spectating) return;
    if (this.roomSpectating) {
      this.goHome();
      return;
    }
    this.spectating = false;
    this.spectateTargetId = null;
    this.spectateJumpHeld = false;
    this.el.spectateHud.classList.add("hidden");
    this.snapCamera();
  }

  /** Hard clear used on home / next race / finish overlay. */
  private stopSpectate() {
    this.spectating = false;
    this.spectateTargetId = null;
    this.spectateJumpHeld = false;
    this.el.spectateHud.classList.add("hidden");
  }

  private refreshSpectateHud() {
    const remote = this.spectateTargetId ? this.remotes.get(this.spectateTargetId) : undefined;
    const name = remote?.name ?? "—";
    this.el.spectateTitle.textContent = this.roomSpectating
      ? `LIVE · ${name}`
      : `SPECTATING · ${name}`;
    const n = this.spectateCandidates().length;
    this.el.spectateHint.textContent = this.roomSpectating
      ? n > 1
        ? "Space / Next · Esc back to DEV"
        : "Esc back to DEV"
      : n > 1
        ? "Space / Next · Esc exit"
        : "Esc exit";
    this.el.spectateNextBtn.classList.toggle("hidden", n <= 1);
  }

  /** @returns false if no living targets remain. */
  private cycleSpectateTarget(dir: 1 | -1): boolean {
    const targets = this.spectateCandidates();
    if (targets.length === 0) {
      this.exitSpectate();
      return false;
    }
    let idx = targets.findIndex((r) => r.id === this.spectateTargetId);
    if (idx < 0) idx = 0;
    else idx = (idx + dir + targets.length) % targets.length;
    this.spectateTargetId = targets[idx]!.id;
    this.refreshSpectateHud();
    this.snapSpectateCamera();
    return true;
  }

  private snapSpectateCamera() {
    const remote = this.spectateTargetId ? this.remotes.get(this.spectateTargetId) : undefined;
    if (!remote) return;
    const x = remote.mesh.position.x;
    const y = remote.mesh.position.y;
    const z = remote.mesh.position.z;
    const heading = remote.mesh.rotation.y;
    this.camPos.set(x - Math.sin(heading) * 12, 4.5 + y, z - Math.cos(heading) * 12);
    this.camLook.set(x + Math.sin(heading) * 8, 1.2 + y, z + Math.cos(heading) * 8);
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
  }

  private birdLookDown = false;

  private updateCamera(dt: number) {
    if (this.spectating) {
      const remote = this.spectateTargetId ? this.remotes.get(this.spectateTargetId) : undefined;
      const dead =
        !remote ||
        (!this.roomSpectating && (remote.wrecked || this.wreckedIds.has(remote.id)));
      if (dead) {
        if (!this.cycleSpectateTarget(1)) {
          this.updateCameraOnPlayer(dt);
        }
        return;
      }
      const x = remote!.mesh.position.x;
      const y = remote!.mesh.position.y;
      const z = remote!.mesh.position.z;
      const heading = remote!.mesh.rotation.y;
      // Match player chase feel — slight speed bias omitted (remote s not always fresh).
      const back = 14;
      const height = 5.0 + y;
      this._camIdeal.set(
        x - Math.sin(heading) * back,
        height,
        z - Math.cos(heading) * back,
      );
      const k = dt <= 0 ? 1 : 1 - Math.exp(-6 * dt);
      this.camPos.lerp(this._camIdeal, k);
      this.camera.position.copy(this.camPos);
      this._camLookTarget.set(
        x + Math.sin(heading) * 10,
        1.4 + y,
        z + Math.cos(heading) * 10,
      );
      this.camLook.lerp(this._camLookTarget, dt <= 0 ? 1 : 1 - Math.exp(-8 * dt));
      this.camera.lookAt(this.camLook);
      return;
    }
    this.updateCameraOnPlayer(dt);
  }

  private updateCameraOnPlayer(dt: number) {
    const s = this.player.state;
    const gy = s.position.y;
    const bird = this.player.mesh.userData.kind === "bird";

    // Hold V in bird mode — straight-down survey view over the bird.
    if (bird && this.birdLookDown) {
      const height = 42 + gy;
      this._camIdeal.set(s.position.x, height, s.position.z);
      const k = dt <= 0 ? 1 : 1 - Math.exp(-8 * dt);
      this.camPos.lerp(this._camIdeal, k);
      this.camera.position.copy(this.camPos);
      this._camLookTarget.set(s.position.x, gy, s.position.z);
      this.camLook.lerp(this._camLookTarget, dt <= 0 ? 1 : 1 - Math.exp(-10 * dt));
      this.camera.lookAt(this.camLook);
      return;
    }

    const back = bird ? 16 : 12 + Math.min(Math.abs(s.speed) * 0.07, 6);
    const height = bird
      ? 6.5 + gy
      : 4.4 + Math.min(Math.abs(s.speed) * 0.028, 1.8) + gy;
    this._camIdeal.set(
      s.position.x - Math.sin(s.heading) * back,
      height,
      s.position.z - Math.cos(s.heading) * back,
    );
    const k = dt <= 0 ? 1 : 1 - Math.exp(-6 * dt);
    this.camPos.lerp(this._camIdeal, k);
    this.camera.position.copy(this.camPos);

    this._camLookTarget.set(
      s.position.x + Math.sin(s.heading) * (bird ? 14 : 10),
      (bird ? 0.4 : 1.4) + gy,
      s.position.z + Math.cos(s.heading) * (bird ? 14 : 10),
    );
    this.camLook.lerp(this._camLookTarget, dt <= 0 ? 1 : 1 - Math.exp(-8 * dt));
    this.camera.lookAt(this.camLook);
  }
}

function escapeHtml(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
