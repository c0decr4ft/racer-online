#!/usr/bin/env node
/**
 * Regression: Find search must not put nsec / nbunksec / bunker URIs on the wire.
 *
 * After COPY KEY, the clipboard holds nsec (63 chars). #social-find-input is
 * maxlength 64 and auto-searches. searchPlayers used to GET /api/players?q=nsec1…
 * and NIP-50 `{search: nsec}` to public relays.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function load(rel) {
  return readFileSync(join(root, rel), "utf8");
}

const directory = load("src/social/directory.ts");
const profile = load("src/nostr/profile.ts");
const ui = load("src/social/ui.ts");
const server = load("server/index.mjs");

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

assert(/export function looksLikeNostrSecret/.test(directory), "directory.ts must export looksLikeNostrSecret");
assert(/source: "secret"/.test(directory), "searchPlayers must return source secret");
assert(
  /if \(looksLikeNostrSecret\(q\)\)/.test(directory),
  "searchPlayers must bail before /players?q=",
);
assert(
  /Don't paste a secret key here/.test(ui),
  "Find UI must warn instead of searching",
);
assert(
  /Never put an nsec/.test(profile) || /nsec1/.test(profile.split("searchProfilesByName")[1] ?? ""),
  "searchProfilesByName must refuse nsec NIP-50 filters",
);
assert(/function looksLikeNostrSecret/.test(server), "server must ignore nsec player queries");
assert(
  /players: blocked \? \[\] : searchPlayers\(q\)/.test(server),
  "GET /players must not search nsec q",
);

let looksLikeNostrSecret;
{
  const start = directory.indexOf("export function looksLikeNostrSecret");
  const brace = directory.indexOf("{", start);
  let depth = 0;
  let end = brace;
  for (let i = brace; i < directory.length; i++) {
    if (directory[i] === "{") depth++;
    else if (directory[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  const src = directory
    .slice(start, end)
    .replace("export function looksLikeNostrSecret(query: string): boolean", "function looksLikeNostrSecret(query)");
  looksLikeNostrSecret = Function(`${src}; return looksLikeNostrSecret;`)();
}

// Real nsec bech32 is 63 chars; Find maxlength is 64, so the whole key fits.
const nsec = `nsec1${"q".repeat(58)}`;
assert(nsec.length === 63, `expected nsec length 63, got ${nsec.length}`);
assert(looksLikeNostrSecret(nsec), "full nsec must be treated as a secret");
assert(looksLikeNostrSecret(nsec.toUpperCase()), "uppercase nsec must be treated as a secret");
assert(looksLikeNostrSecret(` ${nsec} `), "padded nsec must be treated as a secret");
assert(looksLikeNostrSecret("bunker://abc"), "bunker URI must be treated as a secret");
assert(
  looksLikeNostrSecret("nbunksec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"),
  "nbunksec prefix must be treated as a secret",
);
assert(!looksLikeNostrSecret("alice"), "normal names must still search");
assert(
  !looksLikeNostrSecret("npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"),
  "npub search must stay allowed",
);
assert(!looksLikeNostrSecret(""), "empty query is not a secret");

console.log("verify-nsec-search-guard: ok");
