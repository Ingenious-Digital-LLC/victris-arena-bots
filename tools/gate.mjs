// Victris Arena evaluation gate: bot A vs opponent B across maps, fixed seeds, both seats.
//
//   node tools/gate.mjs [--bot bots/sonnet-5-5/strategy.ts] [--opponent astra]
//                       [--games-per-map 20] [--seed-start 1000] [--workers 2]
//                       [--maps arena-21,columns-21,pillars-21] [--stats] [--quiet]
//                       [--json FILE] [--final-gate]
//
// Every game runs in an isolated child Node process so zero module state leaks between games.
// Measures decide() timing (mean, p95, max ms across all ticks), refused_turns, crashes,
// timeouts, and checks game diversity across seeds per map.
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve, relative, basename } from "node:path";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync, mkdirSync } from "node:fs";
import { performance } from "node:perf_hooks";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const THIS_FILE = fileURLToPath(import.meta.url);
const RESULT_PREFIX = "__GATE_RESULT__:";

// GATE_NO_TIME_LIMIT=1 lifts the per-tick and per-match time limits (decision-model "smartest" league only;
// never for a ship gate). Timings are still recorded.
const NO_TIME_LIMIT = process.env.GATE_NO_TIME_LIMIT === "1";

export const HELD_OUT_MIN = 70000;
export const HELD_OUT_MAX = 70083;
export const DEFAULT_BOT_PATH = "bots/sonnet-5-5/strategy.ts";

// Exact snapshot of bots/sonnet-5-5/strategy.ts from 613ad6b, independent of the ladder slot.
const SONNET_V2 = "tools/fixtures/sonnet-5-5-v2.ts";

export const SHORTHANDS = {
  // Live bots in this repo
  "neon": DEFAULT_BOT_PATH,
  "igd-neon": DEFAULT_BOT_PATH,
  "opus": "bots/opus-5-5/strategy.ts",
  "opus-5-5": "bots/opus-5-5/strategy.ts",
  "sol": "bots/gpt-6-2-sol/strategy.ts",
  "gpt-6-2-sol": "bots/gpt-6-2-sol/strategy.ts",
  "fable": "bots/fable-5-2/strategy.ts",
  "fable-5-2": "bots/fable-5-2/strategy.ts",
  "astra": "bots/gpt-6-2-astra/strategy.ts",
  "gpt-6-2-astra": "bots/gpt-6-2-astra/strategy.ts",
  "haiku": "bots/haiku-5-5/strategy.ts",
  "haiku-5-5": "bots/haiku-5-5/strategy.ts",
  // Earlier IGD-Neon versions: Sonnet 5.5's own v2, and the first swarm build
  "sonnet": SONNET_V2,
  "sonnet-5-5": SONNET_V2,
  "sonnet-v2": SONNET_V2,
  "v3": "tools/fixtures/sonnet-5-5-v3/strategy.ts",
};

const SERVER_ONLY_BOTS = new Set(["brawler", "kiter", "champion", "mbot", "house-brawler", "house-kiter", "house-champion", "house-mbot"]);
const BUILTIN_BOTS = new Set(["ts-starter", "random"]);

export function resolveSimPath() {
  const candidates = [
    resolve(ROOT, "vendor/victris/sim/arena-sim.mjs"),
    resolve(ROOT, "../../vendor/victris/sim/arena-sim.mjs"),
    resolve(ROOT, "../vendor/victris/sim/arena-sim.mjs"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`Could not locate vendor/victris/sim/arena-sim.mjs (checked: ${candidates.join(", ")})`);
}

export async function loadSim() {
  return import(pathToFileURL(resolveSimPath()).href);
}

/**
 * Resolve a bot specifier (shorthand, builtin house bot, or file path) into a normalized descriptor.
 * Returns { label, spec, builtin?, absPath? }
 */
export function resolveBotSpec(rawSpec) {
  if (!rawSpec) throw new Error("Empty bot specifier");
  const spec = String(rawSpec).trim();
  if (SERVER_ONLY_BOTS.has(spec)) {
    throw new Error(`'${spec}' is a ladder server house bot and is not shipped in the local simulator. Local opponents: ${Object.keys(SHORTHANDS).slice(0, 10).join(", ")}, astra-v2, sol-v2, fable-v2, ts-starter, random, or any path to a strategy.ts`);
  }
  if (BUILTIN_BOTS.has(spec)) {
    return { label: spec, spec, builtin: spec, absPath: null };
  }
  if (Object.hasOwn(SHORTHANDS, spec)) {
    const absPath = resolve(ROOT, SHORTHANDS[spec]);
    if (!existsSync(absPath)) throw new Error(`Shorthand '${spec}' resolved to missing file: ${absPath}`);
    return { label: spec, spec: absPath, builtin: null, absPath };
  }
  const fromCwd = resolve(process.cwd(), spec);
  const fromRoot = resolve(ROOT, spec);
  const absPath = existsSync(fromCwd) ? fromCwd : existsSync(fromRoot) ? fromRoot : null;
  if (!absPath) {
    throw new Error(`Strategy file not found for '${spec}' (checked ${fromCwd} and ${fromRoot})`);
  }
  const rel = relative(ROOT, absPath).replace(/\\/g, "/");
  const label = !rel.startsWith("..") ? rel : basename(absPath);
  return { label, spec: absPath, builtin: null, absPath };
}

export async function loadStrategy(rawSpec, simMod = null) {
  const sim = simMod ?? (await loadSim());
  const info = typeof rawSpec === "object" && rawSpec !== null && "spec" in rawSpec ? rawSpec : resolveBotSpec(rawSpec);
  if (info.builtin) {
    if (!Object.hasOwn(sim.HOUSE_BOTS, info.builtin)) {
      throw new Error(`Simulator does not provide builtin bot '${info.builtin}'`);
    }
    return { name: info.label, info, bot: sim.HOUSE_BOTS[info.builtin] };
  }
  const mod = await import(pathToFileURL(info.absPath).href);
  if (typeof mod.decide !== "function") {
    throw new Error(`${info.absPath}: missing exported decide(obs, match) function`);
  }
  return {
    name: info.label,
    info,
    bot: {
      start(hello) {
        const match = { id: hello.match_id, rules: hello.rules, hello };
        return (obs) => mod.decide(obs, match);
      },
    },
  };
}

export function classifySeedBand(seedStart, seedEnd) {
  if (seedStart <= HELD_OUT_MAX && seedEnd >= HELD_OUT_MIN) return "FINAL-GATE";
  if (seedStart >= 50000 && seedEnd <= 59999) return "VALIDATION";
  if (seedStart >= 1000 && seedEnd <= 4999) return "DEV";
  return "OTHER";
}

export function checkSeedPolicy(seedStart, gamesPerMap, finalGate = false) {
  const seedEnd = seedStart + gamesPerMap / 2 - 1;
  const band = classifySeedBand(seedStart, seedEnd);
  const overlapsHeldOut = seedStart <= HELD_OUT_MAX && seedEnd >= HELD_OUT_MIN;
  let warning = null;
  if (overlapsHeldOut && !finalGate) {
    warning = `WARNING [seed-policy]: seed range ${seedStart}..${seedEnd} overlaps held-out final gate seeds (${HELD_OUT_MIN}..${HELD_OUT_MAX}). NEVER use held-out seeds during tuning! Pass --final-gate only for final gating (use 1000..4999 for dev, 50000..59999 for validation).`;
  }
  return { seedStart, seedEnd, band, overlapsHeldOut, warning };
}

export function computeTimingStats(samples) {
  if (!samples || samples.length === 0) {
    return { ticks: 0, mean: 0, p95: 0, max: 0 };
  }
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i];
  const sorted = Float64Array.from(samples).sort();
  const n = sorted.length;
  const p95Idx = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  return {
    ticks: n,
    mean: sum / n,
    p95: sorted[p95Idx],
    max: sorted[n - 1],
  };
}

// ---------- one game, executed inside a fresh child process ----------
async function playChildGame(job) {
  const sim = await loadSim();
  const A = await loadStrategy(job.bot, sim);
  const B = await loadStrategy(job.opponent, sim);
  const game = new sim.Game({ seed: job.seed, map: job.map });
  const lim = game.hello(1).rules.limits;
  const seats = { A: job.aSeat, B: 3 - job.aSeat };
  const bots = { A: A.bot, B: B.bot };
  const side = {};
  for (const s of ["A", "B"]) {
    side[s] = {
      fn: bots[s].start(game.hello(seats[s])),
      budget: 0,
      tickMs: [],
      crash: null,
      refused: 0,
      refusedReasons: {},
      timeouts: 0,
      frostCasts: 0,
      frostDashUp: 0,
    };
  }
  let forced = null;
  while (!game.over && !forced) {
    const obs = {};
    for (const s of ["A", "B"]) {
      const o = game.next(seats[s]);
      obs[s] = o;
      // Track prior-tick rejections for accurate reporting even if a later crash/budget forces early exit
      const rejReasons = new Set();
      for (const ev of o.events ?? []) {
        if (ev.kind === "rejected" && ev.fighter === seats[s] && ev.reason !== "timeout" && ev.reason !== "disconnected") {
          rejReasons.add(ev.reason ?? "rejected");
        }
      }
      if (rejReasons.size > 0) {
        side[s].refused++;
        for (const r of rejReasons) side[s].refusedReasons[r] = (side[s].refusedReasons[r] ?? 0) + 1;
      }
    }
    const replies = {};
    for (const s of ["A", "B"]) {
      const o = obs[s];
      const t0 = performance.now();
      let r;
      try {
        r = side[s].fn(o);
      } catch (err) {
        side[s].crash = String(err?.stack ?? err).split("\n").slice(0, 3).join(" | ");
        forced = { loser: s, cause: "crash" };
        break;
      }
      const enforceDeadline = !NO_TIME_LIMIT && (s === "A" || !job.offlineOpponent);
      const dt = performance.now() - t0;
      side[s].tickMs.push(Math.round(dt * 1000) / 1000);
      side[s].budget += dt;
      if (r == null) r = {};
      if (enforceDeadline && dt > lim.tick_ms) {
        r = null;
        side[s].timeouts++;
      } else if (enforceDeadline && side[s].budget > lim.match_budget_ms) {
        side[s].timeouts++;
        forced = { loser: s, cause: "budget" };
        break;
      }
      if (r && r.attack && r.attack.name === "frostburst") {
        side[s].frostCasts++;
        if ((o.enemies ?? []).some((e) => e.dash_cooldown === 0)) side[s].frostDashUp++;
      }
      replies[seats[s]] = r;
    }
    if (forced) break;
    game.step(replies);
  }

  const rec = { map: job.map, seed: job.seed, aSeat: job.aSeat, A: {}, B: {} };
  if (forced) {
    rec.winner = forced.loser === "A" ? "B" : "A";
    rec.reason = forced.cause;
    rec.ticks = Math.max(side.A.tickMs.length, side.B.tickMs.length);
    rec.finalHash = null;
    for (const s of ["A", "B"]) {
      const tStats = computeTimingStats(side[s].tickMs);
      rec[s] = {
        refused: side[s].refused,
        refused_by_reason: side[s].refusedReasons,
        timeouts: side[s].timeouts,
        crashes: side[s].crash ? 1 : 0,
        crash: side[s].crash,
        ms: Math.round(side[s].budget),
        timing: tStats,
        tickMs: side[s].tickMs,
        frostCasts: side[s].frostCasts,
        frostDashUp: side[s].frostDashUp,
      };
    }
    return rec;
  }

  const res = game.result;
  const summary = game.summary();
  const stats = summary.stats;
  const replayTicks = summary.replay?.ticks ?? [];
  if (process.env.GATE_SAVE_DIR && summary.replay) {
    // Optional: keep each game's replay for offline analysis (GATE_SAVE_DIR=dir).
    const { gzipSync } = await import("node:zlib");
    mkdirSync(process.env.GATE_SAVE_DIR, { recursive: true });
    const tag = `${job.map}_${job.seed}_A${job.aSeat}`;
    writeFileSync(resolve(process.env.GATE_SAVE_DIR, `${tag}.jsonl.gz`), gzipSync(sim.encodeReplay(summary.replay)));
  }
  rec.reason = res.reason;
  rec.ticks = res.final_tick;
  rec.winner = res.winner == null ? null : res.winner === seats.A ? "A" : "B";
  rec.finalHash = replayTicks.length ? (replayTicks[replayTicks.length - 1]?.hash ?? null) : null;

  for (const s of ["A", "B"]) {
    const f = stats.fighters.find((x) => x.id === seats[s]);
    const idles = f.server_idles ?? {};
    const idleSum = (pred) => Object.entries(idles).filter(([k]) => pred(k)).reduce((n, [, v]) => n + v, 0);
    const tStats = computeTimingStats(side[s].tickMs);
    rec[s] = {
      refused: f.refused_turns + idleSum((k) => k !== "timeout" && k !== "disconnected"),
      refused_by_reason: { ...(f.refused_turns_by_reason ?? {}), ...Object.fromEntries(Object.entries(idles).filter(([k]) => k !== "timeout" && k !== "disconnected")) },
      timeouts: idles.timeout ?? 0,
      crashes: 0,
      crash: null,
      ms: Math.round(side[s].budget),
      timing: tStats,
      tickMs: side[s].tickMs,
      frostCasts: side[s].frostCasts,
      frostDashUp: side[s].frostDashUp,
      hp: f.hp,
      damage_taken: f.damage_taken,
      damage_dealt: f.damage_dealt,
      taken_by_source: f.taken_by_source,
      dealt_by_source: f.dealt_by_source,
      weapons: f.weapons,
      pickups: f.pickups,
      healed: f.healed,
      wall_slams: f.wall_slams,
      knocked_back: f.knocked_back,
      disqualified: f.disqualified,
    };
  }
  return rec;
}

function runChildProcess(job) {
  return new Promise((ok) => {
    const p = spawn(
      process.execPath,
      [THIS_FILE, "--child", JSON.stringify(job)],
      { env: { ...process.env, NODE_NO_WARNINGS: "1" }, windowsHide: true }
    );
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => {
      ok({
        ...job,
        winner: null,
        reason: "harness_error",
        finalHash: null,
        A: { refused: 0, timeouts: 0, crashes: 0, tickMs: [] },
        B: { refused: 0, timeouts: 0, crashes: 0, tickMs: [] },
        harnessError: `spawn error: ${e.message}`,
      });
    });
    p.on("close", (code) => {
      const lines = out.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith(RESULT_PREFIX)) {
          try {
            ok(JSON.parse(lines[i].slice(RESULT_PREFIX.length)));
            return;
          } catch { /* fall through */ }
        }
      }
      ok({
        ...job,
        winner: null,
        reason: "harness_error",
        finalHash: null,
        A: { refused: 0, timeouts: 0, crashes: 0, tickMs: [] },
        B: { refused: 0, timeouts: 0, crashes: 0, tickMs: [] },
        harnessError: `exit ${code}: ${(err || out).trim().slice(0, 400)}`,
      });
    });
  });
}

/**
 * Programmatic gate runner usable by pool-eval.mjs and h2h.mjs.
 */
export async function runGate({
  bot = DEFAULT_BOT_PATH,
  opponent = "astra",
  gamesPerMap = 20,
  seedStart = 1000,
  workers = 2,
  maps = null,
  quiet = false,
  finalGate = false,
  offlineOpponent = false,
  progressEvery = 50,
} = {}) {
  const sim = await loadSim();
  const allMaps = sim.SHIPPED_MAPS.map((m) => m.name);
  const mapList = maps && maps.length ? maps : allMaps;
  for (const m of mapList) {
    if (!allMaps.includes(m)) throw new Error(`Unknown map '${m}' (shipped: ${allMaps.join(", ")})`);
  }
  const N = Number(gamesPerMap);
  if (!Number.isInteger(N) || N < 2 || N % 2 !== 0) {
    throw new Error("--games-per-map must be an even integer >= 2 (each seed is played in both seats)");
  }
  const S = Number(seedStart);
  if (!Number.isInteger(S)) throw new Error("--seed-start must be an integer");
  const W = Math.max(1, Math.floor(Number(workers)) || 1);

  const botInfo = resolveBotSpec(bot);
  const oppInfo = resolveBotSpec(opponent);
  // Validate early before spawning child processes
  await loadStrategy(botInfo, sim);
  await loadStrategy(oppInfo, sim);

  const seedPolicy = checkSeedPolicy(S, N, finalGate);

  const jobs = [];
  for (const map of mapList) {
    for (let i = 0; i < N / 2; i++) {
      for (const aSeat of [1, 2]) {
        jobs.push({ map, seed: S + i, aSeat, bot: botInfo.spec, opponent: oppInfo.spec, offlineOpponent });
      }
    }
  }

  const t0 = performance.now();
  const rawResults = new Array(jobs.length);
  let next = 0, done = 0;
  await Promise.all(
    Array.from({ length: Math.min(W, jobs.length) }, async () => {
      while (next < jobs.length) {
        const k = next++;
        rawResults[k] = await runChildProcess(jobs[k]);
        done++;
        if (!quiet && progressEvery > 0 && done % progressEvery === 0 && done < jobs.length) {
          process.stderr.write(`  ${done}/${jobs.length} games, ${((performance.now() - t0) / 1000).toFixed(1)} s\n`);
        }
      }
    })
  );
  const wallS = (performance.now() - t0) / 1000;

  // Aggregate global timing samples across ALL ticks before stripping raw arrays from results
  const allTickMsA = [];
  const allTickMsB = [];
  const results = rawResults.map((r) => {
    if (Array.isArray(r.A?.tickMs)) for (const x of r.A.tickMs) allTickMsA.push(x);
    if (Array.isArray(r.B?.tickMs)) for (const x of r.B.tickMs) allTickMsB.push(x);
    const cleanA = r.A ? { ...r.A } : {};
    const cleanB = r.B ? { ...r.B } : {};
    delete cleanA.tickMs;
    delete cleanB.tickMs;
    return { ...r, A: cleanA, B: cleanB };
  });

  const timing = {
    A: computeTimingStats(allTickMsA),
    B: computeTimingStats(allTickMsB),
  };

  // Per-map summaries & game diversity check
  const byMap = {};
  const diversity = {};
  const diversityWarnings = [];
  const tot = { w: 0, l: 0, d: 0, n: 0 };

  for (const map of mapList) {
    const g = results.filter((r) => r.map === map);
    const w = g.filter((r) => r.winner === "A").length;
    const l = g.filter((r) => r.winner === "B").length;
    const d = g.length - w - l;
    tot.w += w; tot.l += l; tot.d += d; tot.n += g.length;
    byMap[map] = {
      w, l, d, n: g.length,
      winPct: g.length ? (100 * w) / g.length : 0,
      scorePct: g.length ? (100 * (w + d / 2)) / g.length : 0,
    };

    const sigOf = (r) => r.finalHash ?? `${r.ticks}|${r.winner}|${r.reason}|${r.A?.hp ?? "?"}|${r.B?.hp ?? "?"}`;
    const uniqAll = new Set(g.map(sigOf)).size;
    const uniqSeat1 = new Set(g.filter((r) => r.aSeat === 1).map(sigOf)).size;
    const uniqSeat2 = new Set(g.filter((r) => r.aSeat === 2).map(sigOf)).size;
    const lowDiversity = g.length >= 6 && (uniqAll <= 2 || (uniqSeat1 === 1 && uniqSeat2 === 1));
    diversity[map] = { unique: uniqAll, games: g.length, uniqueSeat1: uniqSeat1, uniqueSeat2: uniqSeat2, lowDiversity };
    if (lowDiversity) {
      diversityWarnings.push(
        `WARNING [diversity]: ${map} produced only ${uniqAll} unique final state(s) across ${g.length} games (${g.length / 2} seeds x 2 seats; seat1=${uniqSeat1}, seat2=${uniqSeat2}) — bots may be playing the exact same game regardless of seed!`
      );
    }
  }

  const overall = {
    w: tot.w, l: tot.l, d: tot.d, n: tot.n,
    winPct: tot.n ? (100 * tot.w) / tot.n : 0,
    scorePct: tot.n ? (100 * (tot.w + tot.d / 2)) / tot.n : 0,
  };

  const sum = (s, k) => results.reduce((n, r) => n + (r[s]?.[k] ?? 0), 0);
  const harnessErrors = results.filter((r) => r.harnessError);
  const counts = {
    A: { refused: sum("A", "refused"), crashes: sum("A", "crashes"), timeouts: sum("A", "timeouts") },
    B: { refused: sum("B", "refused"), crashes: sum("B", "crashes"), timeouts: sum("B", "timeouts") },
    harnessErrors: harnessErrors.length,
  };

  const refusedReasonsA = {};
  for (const r of results) {
    for (const [k, v] of Object.entries(r.A?.refused_by_reason ?? {})) {
      refusedReasonsA[k] = (refusedReasonsA[k] ?? 0) + v;
    }
  }

  const met55AllMaps = mapList.every((m) => byMap[m].winPct >= 55);
  const cleanA = counts.A.refused === 0 && counts.A.crashes === 0 && counts.A.timeouts === 0 && counts.harnessErrors === 0;

  return {
    bot: botInfo.label,
    botPath: botInfo.spec,
    opponent: oppInfo.label,
    opponentPath: oppInfo.spec,
    gamesPerMap: N,
    seedStart: S,
    seedEnd: seedPolicy.seedEnd,
    seedBand: seedPolicy.band,
    seedWarning: seedPolicy.warning,
    workers: W,
    offlineOpponent,
    maps: mapList,
    wallS,
    byMap,
    overall,
    counts,
    refusedReasonsA,
    timing,
    diversity,
    diversityWarnings,
    met55AllMaps,
    cleanA,
    allTickMsA,
    allTickMsB,
    results,
  };
}

// ---------- CLI ----------
function parseCliArgs(argv) {
  const opt = (k, d) => {
    const i = argv.indexOf("--" + k);
    return i < 0 ? d : argv[i + 1];
  };
  const flag = (k) => argv.includes("--" + k);
  return { opt, flag };
}

async function cliMain() {
  const argv = process.argv.slice(2);
  const { opt, flag } = parseCliArgs(argv);

  if (flag("help") || argv.includes("-h")) {
    console.log(`Usage: node tools/gate.mjs [options]
  --bot <path|shorthand>       Bot under test (default: ${DEFAULT_BOT_PATH})
  --opponent <path|shorthand>  Opponent (default: astra; shorthands: sonnet, opus, sol, fable, astra,
                               v3, v4, astra-v2, sol-v2, fable-v2, ts-starter, random, or path to strategy.ts)
  --games-per-map N            Even integer >= 2 (default: 20)
  --seed-start S               First seed (default: 1000; dev 1000..4999, val 50000..59999, gate 70000..70083)
  --workers W                  Parallel isolated game processes (default: 2)
  --maps m1,m2,...             Comma-separated maps (default: arena-21,columns-21,pillars-21)
  --stats                      Print damage/weapon/pickup/frostburst stats
  --offline-opponent           Measure B's timing without enforcing its tick or match deadline
  --quiet                      Suppress progress lines
  --json FILE                  Write full JSON report to FILE
  --final-gate                 Acknowledge running held-out seeds 70000..70083`);
    return;
  }

  if (flag("child")) {
    const job = JSON.parse(argv[argv.indexOf("--child") + 1]);
    const rec = await playChildGame(job);
    process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(rec)}\n`);
    return;
  }

  const mapsArg = opt("maps", "");
  const maps = mapsArg ? mapsArg.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const run = await runGate({
    bot: opt("bot", DEFAULT_BOT_PATH),
    opponent: opt("opponent", "astra"),
    gamesPerMap: +opt("games-per-map", 20),
    seedStart: +opt("seed-start", 1000),
    workers: +opt("workers", 2),
    maps,
    quiet: flag("quiet"),
    finalGate: flag("final-gate"),
    offlineOpponent: flag("offline-opponent"),
  });

  if (run.seedWarning) {
    console.error(run.seedWarning);
  }

  console.log(`gate [${run.seedBand}]: ${run.bot} vs ${run.opponent}   games/map ${run.gamesPerMap}   seeds ${run.seedStart}..${run.seedEnd} (both seats)   workers ${run.workers}`);
  console.log("map".padEnd(14) + "W-L-D".padEnd(12) + "win%".padEnd(8) + "score%(draw=.5)".padEnd(17) + "uniq/games");
  for (const map of run.maps) {
    const m = run.byMap[map];
    const dv = run.diversity[map];
    console.log(
      map.padEnd(14) +
      `${m.w}-${m.l}-${m.d}`.padEnd(12) +
      m.winPct.toFixed(1).padEnd(8) +
      m.scorePct.toFixed(1).padEnd(17) +
      `${dv.unique}/${dv.games}`
    );
  }
  console.log(
    "ALL".padEnd(14) +
    `${run.overall.w}-${run.overall.l}-${run.overall.d}`.padEnd(12) +
    run.overall.winPct.toFixed(1).padEnd(8) +
    run.overall.scorePct.toFixed(1)
  );

  const c = run.counts;
  console.log(
    `games ${run.overall.n}   refused: A ${c.A.refused} / B ${c.B.refused}   crashes: A ${c.A.crashes} / B ${c.B.crashes}   timeouts: A ${c.A.timeouts} / B ${c.B.timeouts}   harness errors ${c.harnessErrors}   wall ${run.wallS.toFixed(1)} s`
  );
  console.log(
    `decide ms (A): mean ${run.timing.A.mean.toFixed(2)} ms   p95 ${run.timing.A.p95.toFixed(2)} ms   max ${run.timing.A.max.toFixed(2)} ms   (${run.timing.A.ticks} ticks)`
  );
  if (Object.keys(run.refusedReasonsA).length > 0) {
    console.log(`  A refused reasons: ${JSON.stringify(run.refusedReasonsA)}`);
  }
  for (const r of run.results.filter((x) => x.A?.crash || x.B?.crash).slice(0, 3)) {
    console.log(`  crash: ${r.map} seed ${r.seed} seat ${r.aSeat}: ${r.A.crash ?? r.B.crash}`);
  }
  for (const r of run.results.filter((x) => x.harnessError).slice(0, 3)) {
    console.log(`  harness error: ${r.map} seed ${r.seed}: ${r.harnessError}`);
  }
  for (const w of run.diversityWarnings) {
    console.warn(w);
  }
  console.log(
    `bar check: ${run.met55AllMaps ? ">=55% MET on every map" : ">=55% NOT met on every map"}   hygiene: ${run.cleanA ? "CLEAN (0 ref/crash/to)" : "FAILED"}`
  );

  if (flag("stats")) {
    const real = run.results.filter((r) => r.A.damage_taken !== undefined);
    const n = real.length || 1;
    const agg = (s, f) => real.reduce((a, r) => a + f(r[s]), 0);
    const srcs = (s, key) => {
      const o = {};
      for (const r of real) for (const [k, v] of Object.entries(r[s][key] ?? {})) o[k] = (o[k] ?? 0) + v;
      return o;
    };
    for (const s of ["A", "B"]) {
      console.log(`\n${s === "A" ? `bot A (${run.bot})` : `opponent B (${run.opponent})`} over ${n} finished games`);
      const taken = agg(s, (x) => x.damage_taken);
      const dealt = agg(s, (x) => x.damage_dealt);
      const takenSrc = srcs(s, "taken_by_source");
      console.log(`  damage taken ${taken} (${(taken / n).toFixed(1)}/game) by source: ${JSON.stringify(takenSrc)}`);
      console.log(`  wall-slam share of damage taken: ${taken ? (100 * (takenSrc.wall_slam ?? 0) / taken).toFixed(1) : "n/a"} %   knocked back ${agg(s, (x) => x.knocked_back)}   slams dealt ${agg(s, (x) => x.wall_slams)}`);
      console.log(`  damage dealt ${dealt} by source: ${JSON.stringify(srcs(s, "dealt_by_source"))}`);
      const wp = {};
      for (const r of real) {
        for (const [k, v] of Object.entries(r[s].weapons ?? {})) {
          const o = (wp[k] ??= { uses: 0, hits: 0, damage: 0 });
          o.uses += v.uses; o.hits += v.hits; o.damage += v.damage;
        }
      }
      for (const [k, v] of Object.entries(wp)) {
        console.log(`  ${k}: ${v.uses} used, ${v.hits} hit (${v.uses ? (100 * v.hits / v.uses).toFixed(1) : "n/a"} %), ${v.damage} damage`);
      }
      console.log(`  pickups per game ${JSON.stringify(Object.fromEntries(Object.entries(srcs(s, "pickups")).map(([k, v]) => [k, +(v / n).toFixed(2)])))}   hp healed per game ${(agg(s, (x) => x.healed) / n).toFixed(1)}`);
      console.log(`  frostburst casts ${agg(s, (x) => x.frostCasts)}, of which with enemy dash ready ${agg(s, (x) => x.frostDashUp)}`);
      console.log(`  decide ms: mean ${run.timing[s].mean.toFixed(2)} ms, p95 ${run.timing[s].p95.toFixed(2)} ms, max ${run.timing[s].max.toFixed(2)} ms`);
    }
  }

  const jsonPath = opt("json", "");
  if (jsonPath) {
    const outObj = { ...run };
    delete outObj.allTickMsA;
    delete outObj.allTickMsB;
    mkdirSync(dirname(resolve(jsonPath)), { recursive: true });
    writeFileSync(resolve(jsonPath), JSON.stringify(outObj, null, 2));
  }

  process.exitCode = run.cleanA ? 0 : 2;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const a = resolve(process.argv[1]);
  const b = resolve(THIS_FILE);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  await cliMain();
}
