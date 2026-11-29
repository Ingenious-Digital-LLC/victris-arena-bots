// Round-robin of the six bots plus the TypeScript and random starters, in the local simulator.
//   node tools/round-robin.mjs run [--seeds N] [--seed0 S] [--out DIR] [--only a,b] [--workers N]
//   node tools/round-robin.mjs report [--out DIR]
// --workers N (default 1) plays pairs in N parallel child processes; only the parent writes the state file.
// Every pair plays the same seeds, each seed twice with the seats swapped (2N games per pair).
// State is checkpointed after every pair in <out>/round-robin-state.json; finished pairs are skipped.
// Limits are the simulator's shipped ones: 1000 ms a tick, 300000 ms a match, 10 failed ticks in a
// row disqualify. A reply that takes over tick_ms is dropped (a timeout, idle turn). A reply that
// throws is a crash and loses the game on the spot. Failed ticks that lead to disqualification are
// classed timeout / illegal (malformed or schema-invalid turn) by the reason the engine reported.
import { Game, resolveBot, RELEASE, ENGINE_VERSION } from "../vendor/victris/sim/arena-sim.mjs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import { resolve, dirname } from "node:path";
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { SHORTHANDS } from "./gate.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRANTS = [
  { id: "fable-5-2", path: "bots/fable-5-2/strategy.ts", bot: true },
  { id: "opus-5-5", path: "bots/opus-5-5/strategy.ts", bot: true },
  { id: "sonnet-5-5", path: SHORTHANDS["sonnet-5-5"], bot: true },
  { id: "haiku-5-5", path: "bots/haiku-5-5/strategy.ts", bot: true },
  { id: "gpt-6-2-astra", path: "bots/gpt-6-2-astra/strategy.ts", bot: true },
  { id: "gpt-6-2-sol", path: "bots/gpt-6-2-sol/strategy.ts", bot: true },
  { id: "ts-starter", path: "vendor/victris/starters/ts-starter/strategy.ts", bot: false },
  { id: "random", builtin: "random", bot: false },
];
const IDS = ENTRANTS.map((e) => e.id);

const args = process.argv.slice(2);
const cmd = args[0] ?? "run";
const opt = (k, d) => { const i = args.indexOf("--" + k); return i < 0 ? d : args[i + 1]; };
const OUT = resolve(ROOT, opt("out", "results"));
const SEEDS = +opt("seeds", 50);
const SEED0 = +opt("seed0", 40000);
const ONLY = opt("only", "") ? opt("only", "").split(",") : null;
const WORKERS = Math.max(1, Math.floor(+opt("workers", 1)) || 1);
const STATE = resolve(OUT, "round-robin-state.json");
mkdirSync(OUT, { recursive: true });

const pairKey = (a, b) => `${a}|${b}`;
const PAIRS = [];
for (let i = 0; i < IDS.length; i++) for (let j = i + 1; j < IDS.length; j++) PAIRS.push([IDS[i], IDS[j]]);

function loadState() {
  if (existsSync(STATE)) return JSON.parse(readFileSync(STATE, "utf8"));
  return { release: RELEASE, engine: ENGINE_VERSION, seed0: SEED0, seeds: SEEDS, pairs: {}, wallMs: 0, started: new Date().toISOString() };
}
function saveState(st) {
  writeFileSync(STATE + ".tmp", JSON.stringify(st));
  renameSync(STATE + ".tmp", STATE);
}

async function loadEntrant(e) {
  if (e.builtin) return resolveBot(e.builtin).bot;
  const mod = await import(pathToFileURL(resolve(ROOT, e.path)).href);
  if (typeof mod.decide !== "function") throw new Error(`${e.id}: no decide export`);
  return {
    start(hello) {
      const match = { id: hello.match_id, rules: hello.rules, hello };
      return (obs) => mod.decide(obs, match);
    },
  };
}

// One game. Returns {winner: 'A'|'B'|null, reason, ...per-side counters}.
function playGame(A, B, seed, aSeat) {
  const game = new Game({ seed });
  const lim = game.hello(1).rules.limits;
  const tickMs = lim.tick_ms, budgetMs = lim.match_budget_ms;
  const seats = { A: aSeat, B: 3 - aSeat };
  const side = {};
  const bots = { A, B };
  const tally = () => ({ timeouts: 0, rejected: 0, lastFail: null, budget: 0, crash: null, fn: null });
  for (const s of ["A", "B"]) { side[s] = tally(); side[s].fn = bots[s].start(game.hello(seats[s])); }
  let forced = null; // {loser, cause}
  while (!game.over && !forced) {
    const obs = {}, replies = {};
    for (const s of ["A", "B"]) obs[s] = game.next(seats[s]);
    for (const s of ["A", "B"]) {
      const o = obs[s];
      for (const ev of o.events ?? []) {
        if (ev.kind === "rejected" && ev.fighter === seats[s]) {
          side[s].rejected++;
          if (ev.part === "(message)") side[s].lastFail = ev.reason;
        }
      }
      const t0 = performance.now();
      let r;
      try { r = side[s].fn(o); } catch (err) {
        side[s].crash = String(err?.stack ?? err).split("\n").slice(0, 2).join(" | ");
        forced = { loser: s, cause: "crash" };
        break;
      }
      const dt = performance.now() - t0;
      side[s].budget += dt;
      if (dt > tickMs) { r = null; side[s].timeouts++; side[s].lastFail = "timeout"; }
      else if (side[s].budget > budgetMs) { forced = { loser: s, cause: "timeout" }; break; }
      replies[seats[s]] = r;
    }
    if (forced) break;
    game.step(replies);
  }
  const out = { aSeat, ticks: game.over ? (game.result?.final_tick ?? 0) : 0, A: {}, B: {} };
  for (const s of ["A", "B"]) out[s] = { timeouts: side[s].timeouts, rejected: side[s].rejected, ms: Math.round(side[s].budget), crash: side[s].crash };
  if (forced) {
    out.winner = forced.loser === "A" ? "B" : "A";
    out.reason = forced.cause;
    out.loser = forced.loser;
    out.cause = forced.cause;
    return out;
  }
  const res = game.result;
  out.reason = res.reason;
  out.ticks = res.final_tick;
  if (res.winner == null) { out.winner = null; return out; }
  out.winner = res.winner === seats.A ? "A" : "B";
  if (res.reason === "disqualified") {
    out.loser = out.winner === "A" ? "B" : "A";
    const why = side[out.loser].lastFail;
    out.cause = why === "timeout" ? "timeout" : "illegal";
  }
  return out;
}

const blank = () => ({ w: 0, d: 0, l: 0, aCrash: 0, aTimeout: 0, aIllegal: 0, bCrash: 0, bTimeout: 0, bIllegal: 0, aRejected: 0, bRejected: 0, aMs: 0, bMs: 0, aTimeoutTicks: 0, bTimeoutTicks: 0, ticks: 0, units: [] });

async function playPair(A, B) {
  const p = blank();
  const t0 = performance.now();
  for (let i = 0; i < SEEDS; i++) {
    const seed = SEED0 + i;
    let unit = 0; // A's points over the two seat assignments of this seed
    for (const aSeat of [1, 2]) {
      const g = playGame(A, B, seed, aSeat);
      p.ticks += g.ticks;
      p.aMs += g.A.ms; p.bMs += g.B.ms;
      p.aRejected += g.A.rejected; p.bRejected += g.B.rejected;
      p.aTimeoutTicks += g.A.timeouts; p.bTimeoutTicks += g.B.timeouts;
      if (g.winner === "A") { p.w++; unit += 1; } else if (g.winner === "B") p.l++; else { p.d++; unit += 0.5; }
      if (g.loser) {
        const c = g.cause === "crash" ? "Crash" : g.cause === "timeout" ? "Timeout" : "Illegal";
        p[(g.loser === "A" ? "a" : "b") + c]++;
      }
      if (g.A.crash || g.B.crash) (p.crashes ??= []).push({ seed, aSeat, A: g.A.crash, B: g.B.crash });
    }
    p.units.push(unit);
  }
  p.wallMs = Math.round(performance.now() - t0);
  return p;
}

// Child process (--workers > 1): play one pair, send the record to the parent over IPC, exit.
async function child() {
  const A = await loadEntrant(ENTRANTS.find((e) => e.id === args[1]));
  const B = await loadEntrant(ENTRANTS.find((e) => e.id === args[2]));
  const p = await playPair(A, B);
  process.send({ p }, () => process.exit(0));
}

function runPairInChild(a, b) {
  return new Promise((res, rej) => {
    const c = fork(fileURLToPath(import.meta.url), ["child", a, b, "--seeds", String(SEEDS), "--seed0", String(SEED0), "--out", OUT]);
    let got = null;
    c.on("message", (m) => { got = m.p; });
    c.on("error", rej);
    c.on("exit", (code) => (got ? res(got) : rej(new Error(`${a} vs ${b}: child exited ${code} without a result`))));
  });
}

async function run() {
  const st = loadState();
  if (st.seeds !== SEEDS || st.seed0 !== SEED0) throw new Error(`state has seeds=${st.seeds} seed0=${st.seed0}; use a fresh --out or matching flags`);
  const cache = {};
  const get = async (id) => (cache[id] ??= await loadEntrant(ENTRANTS.find((e) => e.id === id)));
  const t00 = performance.now();
  const todo = PAIRS.filter(([a, b]) => !st.pairs[pairKey(a, b)] && !(ONLY && !(ONLY.includes(a) && ONLY.includes(b))));
  const finish = (a, b, p) => {
    st.pairs[pairKey(a, b)] = p;
    st.wallMs += p.wallMs;
    saveState(st); // only the parent writes the state file
    console.log(`${a} vs ${b}: W${p.w} D${p.d} L${p.l}  crash ${p.aCrash}/${p.bCrash} timeout ${p.aTimeout}/${p.bTimeout} illegal ${p.aIllegal}/${p.bIllegal}  ${(p.wallMs / 1000).toFixed(1)}s`);
  };
  if (WORKERS <= 1) {
    for (const [a, b] of todo) finish(a, b, await playPair(await get(a), await get(b)));
  } else {
    let next = 0;
    const lane = async () => {
      while (next < todo.length) {
        const [a, b] = todo[next++];
        finish(a, b, await runPairInChild(a, b));
      }
    };
    await Promise.all(Array.from({ length: Math.min(WORKERS, todo.length) }, lane));
  }
  console.log(`total ${((performance.now() - t00) / 1000).toFixed(0)}s this invocation`);
}

// ---------- report ----------
function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }

function report() {
  const st = loadState();
  const missing = PAIRS.filter(([a, b]) => !st.pairs[pairKey(a, b)]);
  if (missing.length) throw new Error(`${missing.length} pairs unfinished`);
  const games = st.seeds * 2;
  const row = Object.fromEntries(IDS.map((id) => [id, { played: 0, w: 0, d: 0, l: 0, crash: 0, timeout: 0, illegal: 0 }]));
  const mat = {};
  for (const [a, b] of PAIRS) {
    const p = st.pairs[pairKey(a, b)];
    mat[pairKey(a, b)] = p;
    const ra = row[a], rb = row[b];
    ra.played += games; rb.played += games;
    ra.w += p.w; ra.l += p.l; ra.d += p.d;
    rb.w += p.l; rb.l += p.w; rb.d += p.d;
    ra.crash += p.aCrash; ra.timeout += p.aTimeout; ra.illegal += p.aIllegal;
    rb.crash += p.bCrash; rb.timeout += p.bTimeout; rb.illegal += p.bIllegal;
  }
  const pts = (r) => r.w + r.d / 2;
  const rank = (ids, rows) => ids.map((id) => ({ id, ...rows[id], points: pts(rows[id]), share: pts(rows[id]) / rows[id].played })).sort((x, y) => y.points - x.points || x.id.localeCompare(y.id));

  // six bots only: games among the six
  const six = IDS.slice(0, 6);
  const rowSix = Object.fromEntries(six.map((id) => [id, { played: 0, w: 0, d: 0, l: 0 }]));
  const unitsOf = Object.fromEntries(six.map((id) => [id, []])); // per (pair, seed) unit: points of id and units
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) {
    const a = six[i], b = six[j], p = st.pairs[pairKey(a, b)];
    rowSix[a].played += games; rowSix[b].played += games;
    rowSix[a].w += p.w; rowSix[a].l += p.l; rowSix[a].d += p.d;
    rowSix[b].w += p.l; rowSix[b].l += p.w; rowSix[b].d += p.d;
    p.units.forEach((u, s) => { unitsOf[a].push({ key: `${i}-${j}-${s}`, pts: u }); unitsOf[b].push({ key: `${i}-${j}-${s}`, pts: 2 - u }); });
  }
  const sixRank = rank(six, rowSix);
  // bootstrap over (pair,seed) units, shared across bots so differences are paired
  const keys = [...new Set(unitsOf[six[0]].concat(...six.map((s) => unitsOf[s])).map((u) => u.key))];
  const byKey = {}; for (const id of six) for (const u of unitsOf[id]) (byKey[u.key] ??= {})[id] = u.pts;
  const B = 4000, r = rng(12345);
  const draws = six.map(() => []);
  const diffLast = [];
  const lastTwo = [sixRank[4].id, sixRank[5].id];
  for (let b = 0; b < B; b++) {
    const sum = Object.fromEntries(six.map((id) => [id, 0])), cnt = { ...sum };
    for (let n = 0; n < keys.length; n++) {
      const k = keys[Math.floor(r() * keys.length)];
      for (const [id, v] of Object.entries(byKey[k])) { sum[id] += v; cnt[id] += 2; }
    }
    six.forEach((id, i) => draws[i].push(sum[id] / cnt[id]));
    diffLast.push(sum[lastTwo[0]] / cnt[lastTwo[0]] - sum[lastTwo[1]] / cnt[lastTwo[1]]);
  }
  const q = (arr, p) => [...arr].sort((x, y) => x - y)[Math.floor(p * (arr.length - 1))];
  const ci = Object.fromEntries(six.map((id, i) => [id, [q(draws[i], 0.025), q(draws[i], 0.975)]]));
  const dci = [q(diffLast, 0.025), q(diffLast, 0.975)];

  const full = rank(IDS, row);
  const f = (x, n = 3) => x.toFixed(n);
  const pct = (x) => (100 * x).toFixed(1) + "%";
  let md = `# Round-robin: six bots and the starters\n\n`;
  md += `Simulator release ${st.release} (engine ${st.engine}), \`vendor/victris/sim/arena-sim.mjs\`. ${IDS.length} entrants, ${PAIRS.length} pairs, ${games} games per pair (${st.seeds} seeds x 2 seat assignments), ${PAIRS.length * games} games in all. Points: win 1, draw 0.5, loss 0.\n\n`;
  md += `## 1. Standings (all eight)\n\n| # | entrant | played | W | D | L | points | share | crash | timeout | illegal |\n|---|---|---|---|---|---|---|---|---|---|---|\n`;
  full.forEach((x, i) => { md += `| ${i + 1} | ${x.id} | ${x.played} | ${x.w} | ${x.d} | ${x.l} | ${x.points} | ${pct(x.share)} | ${x.crash} | ${x.timeout} | ${x.illegal} |\n`; });
  md += `\nThe last three columns are losses caused by that entrant's own crash, timeout or illegal (malformed) turns.\n\n`;
  md += `## 2. Pair by pair\n\nCell is the row entrant's W-D-L against the column entrant (${games} games).\n\n| |` + IDS.map((i) => ` ${i} |`).join("") + `\n|---|` + IDS.map(() => "---|").join("") + `\n`;
  for (const a of IDS) {
    md += `| **${a}** |`;
    for (const b of IDS) {
      if (a === b) { md += " - |"; continue; }
      const direct = st.pairs[pairKey(a, b)], rev = st.pairs[pairKey(b, a)];
      const [w, d, l] = direct ? [direct.w, direct.d, direct.l] : [rev.l, rev.d, rev.w];
      md += ` ${w}-${d}-${l} |`;
    }
    md += `\n`;
  }
  md += `\n## 3. The six bots alone\n\nGames among the six only (${games * 5} per bot). Interval: 95% bootstrap over (pair, seed) units, resampled jointly so the difference between two bots is paired.\n\n| # | bot | played | W | D | L | points | share | 95% interval |\n|---|---|---|---|---|---|---|---|---|\n`;
  sixRank.forEach((x, i) => { md += `| ${i + 1} | ${x.id} | ${x.played} | ${x.w} | ${x.d} | ${x.l} | ${x.points} | ${pct(x.share)} | ${pct(ci[x.id][0])} to ${pct(ci[x.id][1])} |\n`; });
  const [pen, last] = lastTwo;
  const sep = dci[0] > 0 || dci[1] < 0;
  md += `\n**Last: ${last}.** `;
  md += sep
    ? `${pen} (fifth) leads it by ${pct(sixRank[4].share - sixRank[5].share)} of share; the paired 95% interval on that gap is ${pct(dci[0])} to ${pct(dci[1])}, which excludes zero, so the bottom two are separated beyond the noise.`
    : `${pen} (fifth) and ${last} (sixth) are **within the noise**: the gap in share is ${pct(sixRank[4].share - sixRank[5].share)} and its paired 95% interval is ${pct(dci[0])} to ${pct(dci[1])}, which includes zero. The ranking of the bottom two is not established by this run.`;
  md += `\n\n## 4. How it was run\n\n`;
  md += `- Command: \`${st.command ?? "node tools/round-robin.mjs run --seeds 250"}\` then \`node tools/round-robin.mjs report\`\n`;
  md += `- Seeds: ${st.seed0}..${st.seed0 + st.seeds - 1}, each played twice with seats swapped (map is seed mod map count, as on the ladder)\n`;
  md += `- Simulator: release ${st.release}, engine ${st.engine}; in-process \`Game\` with both fighters stepped by the runner, one process, one game at a time\n`;
  md += `- Limits: the simulator's shipped ones (tick 1000 ms, match budget 300000 ms, max_ticks 600, 10 consecutive failed ticks disqualify). A reply over 1000 ms is dropped as a timeout tick; a thrown exception is a crash and loses on the spot; disqualification is attributed by the engine's reason (timeout vs malformed turn)\n`;
  md += `- Python starter: not run. It is a websocket client (\`import websockets\`), and the simulator does not host it without that package\n`;
  md += `- Bot modules are loaded once and reused across games in the same process\n`;
  md += `- Total run time: ${(st.wallMs / 60000).toFixed(1)} min of game play (${new Date(st.started).toISOString()} start)\n`;
  const crashes = PAIRS.flatMap(([a, b]) => (st.pairs[pairKey(a, b)].crashes ?? []).map((c) => ({ a, b, ...c })));
  md += crashes.length ? `\n### Crashes\n\n${crashes.map((c) => `- ${c.a} vs ${c.b}, seed ${c.seed}, A in seat ${c.aSeat}: ${c.A ?? ""} ${c.B ?? ""}`).join("\n")}\n` : `\nNo crashes.\n`;
  writeFileSync(resolve(OUT, "round-robin.md"), md);
  const raw = { release: st.release, engine: st.engine, seed0: st.seed0, seeds: st.seeds, gamesPerPair: games, wallMs: st.wallMs, standings: full, sixOnly: sixRank.map((x) => ({ ...x, ci95: ci[x.id] })), lastTwoGapCI95: dci, pairs: Object.fromEntries(Object.entries(st.pairs).map(([k, p]) => [k, { ...p, units: undefined }])) };
  writeFileSync(resolve(OUT, "round-robin.json"), JSON.stringify(raw, null, 1));
  console.log(md);
}

if (cmd === "run") await run();
else if (cmd === "child") await child();
else if (cmd === "report") report();
else throw new Error("usage: run|report");
