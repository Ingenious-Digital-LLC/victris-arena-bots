// Pool evaluation against the 5 core baselines (and optionally round-2 v2 bots + ts-starter).
//
//   node tools/pool-eval.mjs [--bot bots/sonnet-5-5/strategy.ts] [--games-per-map 12]
//                            [--seed-start 1000] [--workers 2] [--extended]
//                            [--maps arena-21,columns-21,pillars-21] [--json FILE]
//                            [--quiet] [--final-gate]
//
// Seed policy:
//   Dev/tuning:       1000..4999
//   Validation:       50000..59999
//   Final held-out:   70000..70083 (NEVER used during tuning; requires --final-gate)
import { dirname, resolve } from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { DEFAULT_BOT_PATH, runGate, checkSeedPolicy, computeTimingStats, loadSim, resolveBotSpec } from "./gate.mjs";

const CORE_POOL = [
  "sonnet-5-5",
  "opus-5-5",
  "gpt-6-2-sol",
  "fable-5-2",
  "gpt-6-2-astra",
];
const CORE_FOUR_SLUGS = ["sonnet-5-5", "opus-5-5", "gpt-6-2-sol", "fable-5-2"];
const EXTENDED_ADDITIONS = ["astra-v2", "sol-v2", "fable-v2", "ts-starter"];

const normSpec = (s) => (process.platform === "win32" ? String(s).toLowerCase() : String(s));
const CORE_FOUR_PATHS = new Set(CORE_FOUR_SLUGS.map((slug) => normSpec(resolveBotSpec(slug).spec)));
const ASTRA_PATH = normSpec(resolveBotSpec("gpt-6-2-astra").spec);
const CORE_POOL_PATHS = new Set([...CORE_FOUR_PATHS, ASTRA_PATH]);

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf("--" + k); return i < 0 ? d : argv[i + 1]; };
const flag = (k) => argv.includes("--" + k);

if (flag("help") || argv.includes("-h")) {
  console.log(`Usage: node tools/pool-eval.mjs [options]
  --bot <path|shorthand>   Candidate strategy (default: ${DEFAULT_BOT_PATH})
  --games-per-map N        Even integer >= 2 (default: 12; full gate: 168)
  --seed-start S           First seed (default: 1000; dev 1000..4999, val 50000..59999, gate 70000..70083)
  --workers W              Parallel game processes (default: 2)
  --maps m1,m2,...         Comma-separated maps (default: arena-21,columns-21,pillars-21)
  --extended               Also evaluate against astra-v2, sol-v2, fable-v2, ts-starter
  --opponents a,b,c        Override opponent list (comma-separated shorthands or paths)
  --json FILE              Write structured JSON report to FILE
  --quiet                  Suppress per-opponent progress lines
  --final-gate             Acknowledge running held-out seeds 70000..70083`);
  process.exit(0);
}

const botSpec = opt("bot", DEFAULT_BOT_PATH);
const gamesPerMap = +opt("games-per-map", 12);
const seedStart = +opt("seed-start", 1000);
const workers = Math.max(1, Math.floor(+opt("workers", 2)) || 1);
const extended = flag("extended");
const quiet = flag("quiet");
const finalGate = flag("final-gate");
const mapsArg = opt("maps", "");

const sim = await loadSim();
const maps = mapsArg ? mapsArg.split(",").map((s) => s.trim()).filter(Boolean) : sim.SHIPPED_MAPS.map((m) => m.name);
const botInfo = resolveBotSpec(botSpec);

const opponentsArg = opt("opponents", "");
const opponents = opponentsArg
  ? opponentsArg.split(",").map((s) => s.trim()).filter(Boolean)
  : extended
    ? [...CORE_POOL, ...EXTENDED_ADDITIONS]
    : [...CORE_POOL];

const seedPolicy = checkSeedPolicy(seedStart, gamesPerMap, finalGate);
if (seedPolicy.warning) {
  console.error(seedPolicy.warning);
}

const t0 = performance.now();
console.log(
  `pool-eval [${seedPolicy.band}]: ${botInfo.label} vs ${opponents.length} opponent(s)   games/map ${gamesPerMap}   seeds ${seedPolicy.seedStart}..${seedPolicy.seedEnd} (both seats)   workers ${workers}`
);

const matchups = [];
const globalTickMsA = [];

for (const opp of opponents) {
  if (!quiet) process.stderr.write(`  running vs ${opp} (${gamesPerMap * maps.length} games)...\n`);
  const run = await runGate({
    bot: botSpec,
    opponent: opp,
    gamesPerMap,
    seedStart,
    workers,
    maps,
    quiet: true,
    finalGate,
  });
  for (const x of run.allTickMsA) globalTickMsA.push(x);
  const { allTickMsA: _dropA, allTickMsB: _dropB, ...cleanRun } = run;
  matchups.push(cleanRun);
}

const wallS = (performance.now() - t0) / 1000;
const globalTiming = computeTimingStats(globalTickMsA);

// Evaluate bar criteria
const barChecks = [];
let coreFourPass = true;
let coreFourPresent = 0;
let astraOverallPass = true;
let astraAimPass = true;
let astraPresent = false;
let totalRefused = 0;
let totalCrashes = 0;
let totalTimeouts = 0;
let totalHarnessErrors = 0;
const allDiversityWarnings = [];

const fmtCell = (m) => `${m.w}-${m.l}-${m.d} (${m.winPct.toFixed(1)}%)`;

const colWidths = {
  opp: Math.max(15, ...matchups.map((m) => m.opponent.length + 2)),
  map: 18,
  all: 18,
  hyg: 11,
  ms: 19,
  bar: 10,
};

console.log("");
let header = "opponent".padEnd(colWidths.opp);
for (const map of maps) header += map.padEnd(colWidths.map);
header += "ALL".padEnd(colWidths.all) + "ref/cr/to".padEnd(colWidths.hyg) + "dec mean/p95/max".padEnd(colWidths.ms) + "status";
console.log(header);
console.log("-".repeat(header.length));

for (const r of matchups) {
  totalRefused += r.counts.A.refused;
  totalCrashes += r.counts.A.crashes;
  totalTimeouts += r.counts.A.timeouts;
  totalHarnessErrors += r.counts.harnessErrors;
  for (const w of r.diversityWarnings) allDiversityWarnings.push(`${r.opponent}: ${w}`);

  let status = "info";
  const clean = r.cleanA;
  const oppKey = normSpec(r.opponentPath);
  if (CORE_FOUR_PATHS.has(oppKey)) {
    coreFourPresent++;
    const met = r.met55AllMaps && clean;
    if (!met) coreFourPass = false;
    status = met ? "PASS" : "FAIL";
    barChecks.push({ opponent: r.opponent, rule: ">=55% each map", pass: met });
  } else if (oppKey === ASTRA_PATH) {
    astraPresent = true;
    const reqMet = r.overall.winPct >= 50 && clean;
    const aimMet = r.met55AllMaps && clean;
    if (!reqMet) astraOverallPass = false;
    if (!aimMet) astraAimPass = false;
    status = aimMet ? "AIM!" : reqMet ? "PASS(req)" : "FAIL";
    barChecks.push({ opponent: r.opponent, rule: ">=50% overall (aim >=55%/map)", pass: reqMet, aimPass: aimMet });
  } else {
    status = clean ? (r.met55AllMaps ? "OK(>=55)" : "OK") : "HYGIENE!";
  }

  let line = r.opponent.padEnd(colWidths.opp);
  for (const map of maps) {
    line += fmtCell(r.byMap[map]).padEnd(colWidths.map);
  }
  line += fmtCell(r.overall).padEnd(colWidths.all);
  line += `${r.counts.A.refused}/${r.counts.A.crashes}/${r.counts.A.timeouts}`.padEnd(colWidths.hyg);
  line += `${r.timing.A.mean.toFixed(1)}/${r.timing.A.p95.toFixed(1)}/${r.timing.A.max.toFixed(1)}`.padEnd(colWidths.ms);
  line += status;
  console.log(line);
}

// Totals across core pool (and all opponents)
const sumPool = (list) => {
  const w = list.reduce((a, r) => a + r.overall.w, 0);
  const l = list.reduce((a, r) => a + r.overall.l, 0);
  const d = list.reduce((a, r) => a + r.overall.d, 0);
  const n = list.reduce((a, r) => a + r.overall.n, 0);
  return { w, l, d, n, winPct: n ? (100 * w) / n : 0, scorePct: n ? (100 * (w + d / 2)) / n : 0 };
};

const coreMatchups = matchups.filter((r) => CORE_POOL_PATHS.has(normSpec(r.opponentPath)));
const coreAgg = sumPool(coreMatchups);
const allAgg = sumPool(matchups);

console.log("-".repeat(header.length));
if (coreMatchups.length > 0 && coreMatchups.length !== matchups.length) {
  console.log(
    `CORE-5 TOTAL: ${coreAgg.w}-${coreAgg.l}-${coreAgg.d} (${coreAgg.winPct.toFixed(1)}% win, ${coreAgg.scorePct.toFixed(1)}% score over ${coreAgg.n} games)`
  );
}
console.log(
  `POOL TOTAL:   ${allAgg.w}-${allAgg.l}-${allAgg.d} (${allAgg.winPct.toFixed(1)}% win, ${allAgg.scorePct.toFixed(1)}% score over ${allAgg.n} games)   wall ${wallS.toFixed(1)} s`
);
console.log(
  `HYGIENE (A):  refused ${totalRefused}   crashes ${totalCrashes}   timeouts ${totalTimeouts}   harness errors ${totalHarnessErrors}`
);
console.log(
  `DECIDE (A):   mean ${globalTiming.mean.toFixed(2)} ms   p95 ${globalTiming.p95.toFixed(2)} ms   max ${globalTiming.max.toFixed(2)} ms   (${globalTiming.ticks} ticks)`
);

const hygienePass = totalRefused === 0 && totalCrashes === 0 && totalTimeouts === 0 && totalHarnessErrors === 0;
const fullCoreTested = coreFourPresent === CORE_FOUR_SLUGS.length && astraPresent;
const testedCoreCount = coreFourPresent + (astraPresent ? 1 : 0);
const requiredBarPass = hygienePass && testedCoreCount > 0 && coreFourPass && (!astraPresent || astraOverallPass);
const stretchAimPass = requiredBarPass && astraPresent && astraAimPass;

console.log("");
const barLabel =
  testedCoreCount === 0
    ? "N/A (no core-5 opponents in --opponents)"
    : requiredBarPass
      ? fullCoreTested
        ? "PASS"
        : `PASS (partial: ${testedCoreCount}/5 core opponents)`
      : fullCoreTested
        ? "FAIL"
        : `FAIL (partial: ${testedCoreCount}/5 core opponents)`;
console.log(
  `REQUIRED BAR (core-4 >=55%/map, astra >=50% overall, 0 ref/crash/to): ${barLabel}`
);
if (astraPresent) {
  console.log(`STRETCH AIM  (astra >=55%/map):                                       ${stretchAimPass ? "PASS" : "FAIL"}`);
}

for (const r of matchups) {
  if (Object.keys(r.refusedReasonsA).length > 0) {
    console.log(`  refused reasons vs ${r.opponent}: ${JSON.stringify(r.refusedReasonsA)}`);
  }
  for (const g of r.results.filter((x) => x.A?.crash).slice(0, 2)) {
    console.log(`  crash vs ${r.opponent} (${g.map} seed ${g.seed} seat ${g.aSeat}): ${g.A.crash}`);
  }
}
for (const w of allDiversityWarnings) {
  console.warn(w);
}

const jsonPath = opt("json", "");
if (jsonPath) {
  mkdirSync(dirname(resolve(jsonPath)), { recursive: true });
  writeFileSync(
    resolve(jsonPath),
    JSON.stringify(
      {
        bot: botInfo.label,
        botPath: botInfo.spec,
        gamesPerMap,
        seedStart,
        seedEnd: seedPolicy.seedEnd,
        seedBand: seedPolicy.band,
        workers,
        maps,
        extended,
        opponents,
        wallS,
        coreTotal: coreAgg,
        poolTotal: allAgg,
        hygiene: { refused: totalRefused, crashes: totalCrashes, timeouts: totalTimeouts, harnessErrors: totalHarnessErrors, pass: hygienePass },
        timing: globalTiming,
        bar: { requiredPass: requiredBarPass, stretchAimPass, checks: barChecks },
        diversityWarnings: allDiversityWarnings,
        matchups,
      },
      null,
      2
    )
  );
}

process.exitCode = hygienePass ? 0 : 2;
