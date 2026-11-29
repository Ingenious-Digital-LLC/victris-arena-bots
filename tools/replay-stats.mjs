// Per-fighter statistics of a recorded Victris Arena game (.jsonl or .jsonl.gz).
//
//   node tools/replay-stats.mjs <replay.jsonl|.jsonl.gz> [--json]
import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { ROOT, loadSim } from "./gate.mjs";

const argv = process.argv.slice(2);
const fileArg = argv.find((a) => !a.startsWith("--"));
if (!fileArg || argv.includes("--help") || argv.includes("-h")) {
  console.error("usage: node tools/replay-stats.mjs <replay.jsonl|.jsonl.gz> [--json]");
  process.exit(fileArg ? 0 : 1);
}

const candidates = [
  resolve(process.cwd(), fileArg),
  resolve(ROOT, fileArg),
  resolve(ROOT, "ladder-data/replays", fileArg),
];
const absFile = candidates.find((p) => existsSync(p));
if (!absFile) {
  console.error(`Replay file not found: ${fileArg}`);
  process.exit(1);
}

const { parseReplay, replayRuntime } = await loadSim();
let raw = readFileSync(absFile);
if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) raw = gunzipSync(raw);
const replay = parseReplay(raw.toString("utf8"));
const stats = replayRuntime.replayStats(replay);

if (argv.includes("--json")) {
  console.log(JSON.stringify(stats, null, 2));
  process.exit(0);
}

console.log(`${stats.map} seed ${stats.seed}: ${stats.ticks} ticks, winner ${stats.winner} (${stats.reason})`);
for (const f of stats.fighters) {
  console.log(`\nfighter ${f.id} ${f.name} ${f.version}: hp ${f.hp}, ${f.alive ? "alive" : "dead"}`);
  console.log(`  damage taken ${f.damage_taken} by ${JSON.stringify(f.taken_by_source)}`);
  console.log(`  damage dealt ${f.damage_dealt} by ${JSON.stringify(f.dealt_by_source)}`);
  for (const [k, w] of Object.entries(f.weapons)) {
    console.log(`  ${k}: ${w.uses} used, ${w.hits} hit${w.uses ? ` (${(100 * w.hits / w.uses).toFixed(0)}%)` : ""}, ${w.damage} damage`);
  }
  console.log(`  pickups ${JSON.stringify(f.pickups)}, healed ${f.healed}, wall slams dealt ${f.wall_slams}, knocked back ${f.knocked_back}, stunned ${f.stunned}, refused turns ${f.refused_turns}`);
}
