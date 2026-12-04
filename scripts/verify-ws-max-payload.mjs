/**
 * Regression: WebSocketServer must set parser-level maxPayload so oversize
 * frames are rejected before Node buffers them (ws default is 100 MiB).
 *
 * Run: node scripts/verify-ws-max-payload.mjs
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const here = dirname(fileURLToPath(import.meta.url));
const indexSrc = readFileSync(join(here, "../server/index.mjs"), "utf8");

assert(
  /const\s+WS_MAX_PAYLOAD\s*=\s*16_384/.test(indexSrc),
  "server/index.mjs must define WS_MAX_PAYLOAD = 16_384",
);
assert(
  /new\s+WebSocketServer\(\{\s*server:\s*httpServer,\s*maxPayload:\s*WS_MAX_PAYLOAD\s*\}\)/.test(
    indexSrc.replace(/\s+/g, " "),
  ),
  "WebSocketServer must pass maxPayload: WS_MAX_PAYLOAD (parser-level cap)",
);

const LIMIT = 16_384;
const httpServer = createServer((_req, res) => {
  res.writeHead(404);
  res.end();
});

await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
const { port } = httpServer.address();

const wss = new WebSocketServer({ server: httpServer, maxPayload: LIMIT });
/** @type {Buffer[]} */
const seen = [];
/** @type {Error[]} */
const serverErrors = [];
wss.on("connection", (socket) => {
  // Same as server/index.mjs — maxPayload rejects via an 'error' event.
  socket.on("error", (err) => {
    serverErrors.push(err);
  });
  socket.on("message", (data) => {
    seen.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
  });
});

const ws = new WebSocket(`ws://127.0.0.1:${port}`);
await new Promise((resolve, reject) => {
  ws.once("open", resolve);
  ws.once("error", reject);
});

const oversized = Buffer.alloc(LIMIT + 1, 0x61);
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("timed out waiting for oversize close")), 5_000);
  ws.once("close", (code) => {
    clearTimeout(timer);
    try {
      assert(code === 1009, `expected close 1009, got ${code}`);
      resolve(undefined);
    } catch (err) {
      reject(err);
    }
  });
  ws.once("error", () => {
    /* expected when peer aborts mid-frame */
  });
  ws.send(oversized);
});

assert(seen.length === 0, "oversize frame must never reach the message handler");
assert(
  serverErrors.some((err) => err && /** @type {{ code?: string }} */ (err).code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"),
  "server must reject via WS_ERR_UNSUPPORTED_MESSAGE_LENGTH",
);

wss.close();
await new Promise((resolve) => httpServer.close(resolve));

console.log("verify-ws-max-payload: ok");
