// Plays one bot on the Victris Arena public ladder, and optionally on Leagues too.
//   BOT_SLUG=<slug> ARENA_TOKEN=<token> [ARENA_LADDERS=public,<league id>] node runner/play.mjs
// Loads bots/<slug>/strategy.ts unchanged (Node strips the types) and answers every observation
// with its decide(). The protocol follows the TypeScript starter's bot.ts. A bot token allows one
// connection, so with several ladders in ARENA_LADDERS the bot plays them in turn, one match each,
// over the same connection. A queue for the public ladder carries no ladder_id; a League's carries
// its id. A League that refuses the bot (not enrolled, closed, unknown) is dropped from the
// rotation for this process's life and the bot keeps playing the others. Reconnects with backoff
// (1 s, doubling to 30 s). Logs match results; never logs the token.
import WebSocket from "ws";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const slug = process.env.BOT_SLUG ?? "";
const token = process.env.ARENA_TOKEN ?? "";
const url = process.env.ARENA_URL ?? "wss://victrisarena.com/bot";
const log = (...a) => console.log(new Date().toISOString(), slug, ...a);
const fail = (msg) => { console.error(new Date().toISOString(), slug, msg); process.exit(1); };

if (!/^[a-z0-9-]+$/.test(slug)) fail("BOT_SLUG is missing or malformed");
if (!token) fail("ARENA_TOKEN is not set");
const strategyPath = resolve(ROOT, "bots", slug, "strategy.ts");
if (!existsSync(strategyPath)) fail(`no strategy at bots/${slug}/strategy.ts`);
const { decide } = await import(pathToFileURL(strategyPath).href);
if (typeof decide !== "function") fail("strategy.ts has no decide export");

// The ladder rates every game for `version`: ARENA_VERSION if set, else the bot's own
// bots/<slug>/VERSION file, else v1.
const versionFile = resolve(ROOT, "bots", slug, "VERSION");
const version = process.env.ARENA_VERSION || (existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : "") || "v1";
let ladders = (process.env.ARENA_LADDERS || "public").split(",").map((l) => l.trim()).filter(Boolean);
for (const l of ladders) if (!/^[A-Za-z0-9_-]{1,64}$/.test(l)) fail(`ARENA_LADDERS has a malformed ladder id`);
if (!ladders.includes("public")) ladders.unshift("public");
let ladderIdx = 0; // index into ladders of the ladder the next queue goes to
const ladder = () => ladders[ladderIdx % ladders.length];
const queueMessage = () => JSON.stringify(ladder() === "public" ? { type: "queue", version } : { type: "queue", version, ladder_id: ladder() });
// Refusals that concern one League only: drop it and keep playing the others.
const LADDER_ERRORS = new Set(["unknown_ladder", "ladder_closed", "enrollment_required", "wrong_ladder", "membership_revoked", "ladder_unavailable"]);

// Errors reconnecting can't fix (from the starter). The process exits 1 and Swarm restarts it
// after its restart delay, so a bad token shows up as a slow restart loop in the logs.
const FATAL = new Set([
  "missing_authorization", "invalid_token", "suspended", "banned", "retired", "account_banned",
  "account_required", "human_only", "replaced", "unknown_ladder", "ladder_closed",
  "enrollment_required", "wrong_ladder", "membership_revoked", "ladder_unavailable",
]);

let match = null; // { id, rules, hello }, kept across a reconnect with the same match_id
let stats = null; // per-match decide timing
let delay = 1000;
let stopping = false;
let socket = null;
let record = { win: 0, loss: 0, draw: 0 };

function reply(obs) {
  let turn = {};
  if (match) {
    const t0 = performance.now();
    try {
      turn = decide(obs, match) ?? {};
    } catch (e) {
      console.error(new Date().toISOString(), slug, `decide failed on tick ${obs.tick}: ${e?.message ?? e}`);
    }
    const ms = performance.now() - t0;
    stats.ticks++;
    stats.total += ms;
    if (ms > stats.max) stats.max = ms;
  }
  return JSON.stringify({ tick: obs.tick, ...turn });
}

function connect() {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 10_000 });
  socket = ws;
  let fatal = false;
  let heartbeat;
  let pongTimeout;
  let pendingPing = null;
  let pingId = 0;
  ws.on("open", () => {
    log(`connected; queueing on ${ladder()} as ${version}`);
    ws.send(queueMessage());
    heartbeat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN || pendingPing !== null) return;
      pendingPing = String(++pingId);
      pongTimeout = setTimeout(() => {
        log("heartbeat timeout: no pong in 20 s");
        ws.terminate();
      }, 20_000);
      ws.ping(pendingPing);
    }, 20_000);
  });
  ws.on("pong", (data) => {
    if (pendingPing === null || data.toString() !== pendingPing) return;
    clearTimeout(pongTimeout);
    pendingPing = null;
  });
  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.type !== "error") delay = 1000;
    switch (msg.type) {
      case "server_draining":
        log(`server draining, deadline ${msg.drain_deadline}`);
        break;
      case "hello":
        if (match?.id !== msg.match_id) {
          match = { id: msg.match_id, rules: msg.rules, hello: msg };
          stats = { ticks: 0, total: 0, max: 0 };
          log(`match ${msg.match_id} started on ${ladder()}`);
        } else log(`match ${msg.match_id} resumed`);
        ws.send(JSON.stringify({ type: "ready" }));
        break;
      case "observation":
        ws.send(reply(msg));
        break;
      case "end": {
        if (msg.result in record) record[msg.result]++;
        const s = stats && stats.ticks ? ` decide avg ${(stats.total / stats.ticks).toFixed(2)} ms max ${stats.max.toFixed(1)} ms` : "";
        log(`match ${match?.id ?? "?"} ${msg.result} (${msg.reason}, tick ${msg.final_tick})${s}${msg.watch_url ? ` ${msg.watch_url}` : ""} | record W${record.win} L${record.loss} D${record.draw}`);
        match = null;
        stats = null;
        ladderIdx = (ladderIdx + 1) % ladders.length;
        if (!stopping) ws.send(queueMessage());
        break;
      }
      case "error":
        log(`server error ${msg.code} on ${ladder()}: ${msg.message}`);
        if (LADDER_ERRORS.has(msg.code) && ladder() !== "public" && !match) {
          log(`dropping ${ladder()} from the rotation`);
          ladders = ladders.filter((l) => l !== ladder());
          ladderIdx = 0;
          if (ws.readyState === WebSocket.OPEN) ws.send(queueMessage());
        } else if (FATAL.has(msg.code)) { fatal = true; ws.close(); }
        break;
    }
  });
  ws.on("error", (e) => log(`connection error: ${e.message}`));
  ws.on("close", () => {
    clearInterval(heartbeat);
    clearTimeout(pongTimeout);
    if (stopping) process.exit(0);
    if (fatal) process.exit(1);
    log(`disconnected; reconnecting in ${delay / 1000} s`);
    setTimeout(connect, delay);
    delay = Math.min(delay * 2, 30_000);
  });
}

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    stopping = true;
    log(`${sig}: closing`);
    if (socket && socket.readyState === WebSocket.OPEN) socket.close();
    else process.exit(0);
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

log(`loaded bots/${slug}/strategy.ts`);
connect();
