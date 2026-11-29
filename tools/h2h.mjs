// Head-to-head round-robin between multiple candidate strategy.ts paths (or shorthands).
//
//   node tools/h2h.mjs <bot1> <bot2> [bot3 ...] [--games-per-map 12] [--seed-start 1000]
//                      [--workers 2] [--maps arena-21,columns-21,pillars-21]
//                      [--json FILE] [--quiet] [--final-gate]
//
// Every game runs in an isolated child process (via tools/gate.mjs), both seats on every seed.
import { dirname, resolve } from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { runGate, checkSeedPolicy, computeTimingStats, loadSim, resolveBotSpec } from "./gate.mjs";

const argv = process.argv.slice(2);
const VALUE_FLAGS = new Set(["--games-per-map", "--seed-start", "--workers", "--maps", "--json", "--bots"]);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i < 0 ? d : argv[i + 1]; };
const flag = (k) => argv.includes("--" + k);

if (flag("help") || argv.includes("-h")) {
  console.log(`Usage: node tools/h2h.mjs <bot1> <bot2> [bot3 ...] [options]
  <botN>                   Shorthand name or path to strategy.ts (at least 2 required; or use --bots a,b,c)
  --games-per-map N        Even integer >= 2 (default: 12)
  --seed-start S           First seed (default: 1000)
  --workers W              Parallel game processes (default: 2)
  --maps m1,m2,...         Comma-separated maps (default: arena-21,columns-21,pillars-21)
  --json FILE              Write structured JSON report to FILE
  --quiet                  Suppress per-pair progress lines
  --final-gate             Acknowledge running held-out seeds 70000..70083`);
  process.exit(0);
}

const botsFlag = opt("bots", "");
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (VALUE_FLAGS.has(a)) { i++; continue; }
  if (a.startsWith("--")) continue;
  positional.push(a);
}
const rawBots = botsFlag ? botsFlag.split(",").map((s) => s.trim()).filter(Boolean) : positional;
if (rawBots.length < 2) {
  console.error("Usage: node tools/h2h.mjs <bot1> <bot2> [bot3 ...] [--games-per-map 12] [--seed-start 1000] [--workers 2]");
  process.exit(1);
}

const gamesPerMap = +opt("games-per-map", 12);
const seedStart = +opt("seed-start", 1000);
const workers = Math.max(1, Math.floor(+opt("workers", 2)) || 1);
const quiet = flag("quiet");
const finalGate = flag("final-gate");
const mapsArg = opt("maps", "");

const sim = await loadSim();
const maps = mapsArg ? mapsArg.split(",").map((s) => s.trim()).filter(Boolean) : sim.SHIPPED_MAPS.map((m) => m.name);

const entrants = rawBots.map((spec, idx) => {
  const info = resolveBotSpec(spec);
  // Short unique display name
  let shortName = info.label;
  if (shortName.endsWith("/strategy.ts")) {
    const parts = shortName.split("/");
    shortName = parts.length >= 2 ? parts[parts.length - 2] : shortName;
  }
  return { idx, raw: spec, label: info.label, name: shortName, info };
});

// Disambiguate duplicate short names
const nameCounts = new Map();
for (const e of entrants) nameCounts.set(e.name, (nameCounts.get(e.name) ?? 0) + 1);
const seen = new Map();
for (const e of entrants) {
  if (nameCounts.get(e.name) > 1) {
    const k = (seen.get(e.name) ?? 0) + 1;
    seen.set(e.name, k);
    e.name = `${e.name}#${k}`;
  }
}

const seedPolicy = checkSeedPolicy(seedStart, gamesPerMap, finalGate);
if (seedPolicy.warning) console.error(seedPolicy.warning);

const pairs = [];
for (let i = 0; i < entrants.length; i++) {
  for (let j = i + 1; j < entrants.length; j++) {
    pairs.push([entrants[i], entrants[j]]);
  }
}

const t0 = performance.now();
console.log(
  `h2h [${seedPolicy.band}]: ${entrants.length} entrants (${pairs.length} pairs)   games/map ${gamesPerMap}   seeds ${seedPolicy.seedStart}..${seedPolicy.seedEnd} (both seats)   workers ${workers}`
);

const statsByName = Object.fromEntries(
  entrants.map((e) => [
    e.name,
    { name: e.name, label: e.label, w: 0, l: 0, d: 0, n: 0, refused: 0, crashes: 0, timeouts: 0, tickMs: [] },
  ])
);
const matrix = {};
const pairRuns = [];
let totalHarnessErrors = 0;

for (const [a, b] of pairs) {
  if (!quiet) process.stderr.write(`  ${a.name} vs ${b.name} (${gamesPerMap * maps.length} games)...\n`);
  const run = await runGate({
    bot: a.raw,
    opponent: b.raw,
    gamesPerMap,
    seedStart,
    workers,
    maps,
    quiet: true,
    finalGate,
  });
  totalHarnessErrors += run.counts.harnessErrors;

  const sa = statsByName[a.name];
  const sb = statsByName[b.name];
  sa.w += run.overall.w; sa.l += run.overall.l; sa.d += run.overall.d; sa.n += run.overall.n;
  sb.w += run.overall.l; sb.l += run.overall.w; sb.d += run.overall.d; sb.n += run.overall.n;
  sa.refused += run.counts.A.refused; sa.crashes += run.counts.A.crashes; sa.timeouts += run.counts.A.timeouts;
  sb.refused += run.counts.B.refused; sb.crashes += run.counts.B.crashes; sb.timeouts += run.counts.B.timeouts;
  for (const x of run.allTickMsA) sa.tickMs.push(x);
  for (const x of run.allTickMsB) sb.tickMs.push(x);

  matrix[`${a.name}|${b.name}`] = { w: run.overall.w, l: run.overall.l, d: run.overall.d, winPct: run.overall.winPct, scorePct: run.overall.scorePct };
  matrix[`${b.name}|${a.name}`] = {
    w: run.overall.l,
    l: run.overall.w,
    d: run.overall.d,
    winPct: run.overall.n ? (100 * run.overall.l) / run.overall.n : 0,
    scorePct: run.overall.n ? (100 * (run.overall.l + run.overall.d / 2)) / run.overall.n : 0,
  };

  const mapLine = maps.map((m) => `${m.split("-")[0]} ${run.byMap[m].w}-${run.byMap[m].l}-${run.byMap[m].d}`).join(" | ");
  console.log(
    `  ${a.name} vs ${b.name}: ${run.overall.w}-${run.overall.l}-${run.overall.d} (${run.overall.winPct.toFixed(1)}% win)   [${mapLine}]`
  );
  for (const w of run.diversityWarnings) console.warn(`  ${a.name} vs ${b.name}: ${w}`);

  const { allTickMsA: _dropA, allTickMsB: _dropB, ...cleanRun } = run;
  pairRuns.push({ a: a.name, b: b.name, ...cleanRun });
}

const wallS = (performance.now() - t0) / 1000;

// Finalize standings
const standings = entrants
  .map((e) => {
    const s = statsByName[e.name];
    const timing = computeTimingStats(s.tickMs);
    const winPct = s.n ? (100 * s.w) / s.n : 0;
    const scorePct = s.n ? (100 * (s.w + s.d / 2)) / s.n : 0;
    return {
      name: s.name,
      label: s.label,
      w: s.w, l: s.l, d: s.d, n: s.n,
      winPct,
      scorePct,
      refused: s.refused,
      crashes: s.crashes,
      timeouts: s.timeouts,
      timing,
    };
  })
  .sort((x, y) => y.scorePct - x.scorePct || y.winPct - x.winPct || x.name.localeCompare(y.name));

console.log("\n=== Standings ===");
const nw = Math.max(14, ...standings.map((s) => s.name.length + 2));
console.log(
  "#".padEnd(4) +
  "entrant".padEnd(nw) +
  "W-L-D".padEnd(13) +
  "win%".padEnd(8) +
  "score%".padEnd(9) +
  "ref/cr/to".padEnd(11) +
  "dec mean/p95/max"
);
standings.forEach((s, i) => {
  console.log(
    String(i + 1).padEnd(4) +
    s.name.padEnd(nw) +
    `${s.w}-${s.l}-${s.d}`.padEnd(13) +
    s.winPct.toFixed(1).padEnd(8) +
    s.scorePct.toFixed(1).padEnd(9) +
    `${s.refused}/${s.crashes}/${s.timeouts}`.padEnd(11) +
    `${s.timing.mean.toFixed(1)}/${s.timing.p95.toFixed(1)}/${s.timing.max.toFixed(1)}`
  );
});

console.log("\n=== Head-to-Head Matrix (row vs col: W-L-D win%) ===");
const cw = Math.max(15, ...standings.map((s) => s.name.length + 2));
console.log("".padEnd(nw) + standings.map((s) => s.name.padEnd(cw)).join(""));
for (const row of standings) {
  let line = row.name.padEnd(nw);
  for (const col of standings) {
    if (row.name === col.name) {
      line += "-".padEnd(cw);
    } else {
      const m = matrix[`${row.name}|${col.name}`];
      line += `${m.w}-${m.l}-${m.d} (${m.winPct.toFixed(0)}%)`.padEnd(cw);
    }
  }
  console.log(line);
}
console.log(`\ntotal wall: ${wallS.toFixed(1)} s   harness errors: ${totalHarnessErrors}`);

const jsonPath = opt("json", "");
if (jsonPath) {
  mkdirSync(dirname(resolve(jsonPath)), { recursive: true });
  writeFileSync(
    resolve(jsonPath),
    JSON.stringify(
      {
        entrants: entrants.map((e) => ({ name: e.name, label: e.label, path: e.info.spec })),
        gamesPerMap,
        seedStart,
        seedEnd: seedPolicy.seedEnd,
        seedBand: seedPolicy.band,
        workers,
        maps,
        wallS,
        harnessErrors: totalHarnessErrors,
        standings,
        matrix,
        pairs: pairRuns,
      },
      null,
      2
    )
  );
}

const anyBad = totalHarnessErrors > 0 || standings.some((s) => s.refused + s.crashes + s.timeouts > 0);
process.exitCode = anyBad ? 2 : 0;
