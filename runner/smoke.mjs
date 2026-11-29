// Smoke test for play.mjs without the live ladder: a local WebSocket server that hosts one
// simulator game (the bot vs the built-in random bot) per queue message, using the ladder's
// message shapes (hello, observation, end). Needs vendor/ (gitignored; see the README).
//   node runner/smoke.mjs <slug> [matches=2]
// Passes when the bot finishes every match, queues on the expected ladders in turn and the token
// never appears in the bot's output.
import { WebSocketServer } from "ws";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Game, resolveBot } from "../vendor/victris/sim/arena-sim.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const slug = process.argv[2];
const want = +(process.argv[3] ?? 2);
const TOKEN = "smoke-token-" + Math.random().toString(36).slice(2);
const wss = new WebSocketServer({ port: 0 });
const port = wss.address().port;
let ended = 0, badQueue = 0, authOk = 0, badVersion = 0, seenVersion = "";
const expectVersion = process.env.EXPECT_VERSION; // optional: fail unless every queue carries it
// ARENA_LADDERS (passed through to the bot): the bot must alternate between the public ladder (no
// ladder_id) and the configured Leagues. SMOKE_REFUSE=1: the server refuses the first League queue
// with enrollment_required, and the bot must keep playing public only.
const leagues = (process.env.ARENA_LADDERS || "").split(",").map((l) => l.trim()).filter((l) => l && l !== "public");
const refuse = process.env.SMOKE_REFUSE === "1";
const queued = []; // ladder of each queue message, "public" when it carries no ladder_id
let refused = 0;

wss.on("connection", (ws, req) => {
  if (req.headers.authorization === `Bearer ${TOKEN}`) authOk++;
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === "queue") {
      const ladder = "ladder_id" in msg ? msg.ladder_id : "public";
      queued.push(ladder);
      if (ladder !== "public" && !leagues.includes(ladder)) badQueue++;
      seenVersion = msg.version;
      if (expectVersion && msg.version !== expectVersion) badVersion++;
      if (refuse && ladder !== "public") {
        refused++;
        ws.send(JSON.stringify({ type: "error", code: "enrollment_required", message: "smoke: not enrolled" }));
        return;
      }
      play(ws, ended);
    }
  });
});

function play(ws, seed) {
  const game = new Game({ seed });
  const opp = resolveBot("random").bot.start(game.hello(2));
  const hello = game.hello(1);
  ws.send(JSON.stringify({ type: "hello", ...hello }));
  const onMsg = (data) => {
    const m = JSON.parse(data.toString());
    if (m.type === "ready") return tick(null);
    if (typeof m.tick === "number" && !m.type) tick(m);
  };
  ws.on("message", onMsg);
  let pending = null;
  function tick(reply) {
    if (pending && reply) {
      const { tick: _t, ...turn } = reply;
      game.step({ 1: turn, 2: opp(pending.opp) });
    }
    if (game.over) {
      ws.off("message", onMsg);
      const r = game.result;
      const result = r.winner == null ? "draw" : r.winner === 1 ? "win" : "loss";
      ended++;
      ws.send(JSON.stringify({ type: "end", result, reason: r.reason, final_tick: r.final_tick }));
      if (ended >= want) setTimeout(finish, 300);
      return;
    }
    const me = game.next(1);
    pending = { opp: game.next(2) };
    ws.send(JSON.stringify({ type: "observation", ...me }));
  }
}

let out = "";
const child = spawn(process.execPath, [resolve(ROOT, "runner/play.mjs")], {
  env: { ...process.env, BOT_SLUG: slug, ARENA_TOKEN: TOKEN, ARENA_URL: `ws://127.0.0.1:${port}` },
});
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (out += d));
const timer = setTimeout(() => finish("timeout"), 120_000);

function finish(why) {
  clearTimeout(timer);
  child.kill("SIGTERM");
  setTimeout(() => {
    const leaked = out.includes(TOKEN);
    // Expected order of queues: public first, then one match per ladder in turn; after a refusal,
    // public only.
    let rotationOk = queued[0] === "public";
    if (leagues.length && !refuse) {
      const cycle = ["public", ...leagues];
      rotationOk &&= queued.every((l, i) => l === cycle[i % cycle.length]) && queued.some((l) => l !== "public");
    } else if (refuse) {
      rotationOk &&= refused === 1 && queued.filter((l) => l !== "public").length === 1;
    } else {
      rotationOk &&= queued.every((l) => l === "public");
    }
    const ok = !why && ended >= want && badQueue === 0 && rotationOk && authOk > 0 && badVersion === 0 && !leaked && !/decide failed/.test(out);
    process.stdout.write(out.split("\n").slice(-4).join("\n") + "\n");
    console.log(`smoke ${slug}: ${ok ? "PASS" : "FAIL"} matches=${ended}/${want} auth=${authOk > 0} version=${seenVersion || "none"} queues=${queued.join(">")} unexpected_ladder=${badQueue} token_in_output=${leaked}${why ? " " + why : ""}`);
    process.exit(ok ? 0 : 1);
  }, 500);
}
