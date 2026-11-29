// Play one local simulator game between two strategy.ts files and dump per-tick states as JSON.
//   node tools/play-local.mjs <arena-sim.mjs> <botA strategy.ts> <botB strategy.ts> <map> <seed> <out.json> [--raw]
// Bot A takes seat 1, bot B seat 2. States come from replayRuntime.simulate(..., {keepStates:true}).
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";

const [simPath, pathA, pathB, map, seedArg, out] = process.argv.slice(2);
const raw = process.argv.includes("--raw");
const url = (p) => pathToFileURL(resolve(p)).href;
const sim = await import(url(simPath));

async function load(path) {
  const mod = await import(url(path));
  return { start: (hello) => { const m = { id: hello.match_id, rules: hello.rules, hello }; return (obs) => mod.decide(obs, m); } };
}
const bots = { 1: await load(pathA), 2: await load(pathB) };
const game = new sim.Game({ seed: +seedArg, map });
const fns = { 1: bots[1].start(game.hello(1)), 2: bots[2].start(game.hello(2)) };
while (!game.over) {
  const replies = {};
  for (const s of [1, 2]) replies[s] = fns[s](game.next(s)) ?? {};
  game.step(replies);
}
const summary = game.summary();
const sims = sim.replayRuntime.simulate(summary.replay, { keepStates: true, verifyHashes: true });
const res = game.result;
if (raw) { console.log(JSON.stringify(sims.states[40]).slice(0, 3000)); process.exit(0); }
console.log(JSON.stringify({ map, seed: +seedArg, winner: res.winner, reason: res.reason, ticks: res.final_tick }));
if (out) {
  writeFileSync(out, JSON.stringify({
    engine: sim.ENGINE_VERSION, map, seed: +seedArg, result: res,
    names: { 1: pathA, 2: pathB }, header: summary.replay.header, states: sims.states,
  }));
}
