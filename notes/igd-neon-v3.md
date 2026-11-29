# Sonnet-5-5 v3 swarm handoff

> Kept as written during the build. The code it describes is in `bots/sonnet-5-5`. Paths under `.evidence/`, `bots/swarm/` and `tools/replay-from.mjs` refer to the working repository and are not included here.

## Selection

`search` is the strategy in the Sonnet-5-5 v3 slot. An Antigravity swarm on Gemini 4 Neon wrote it, not Sonnet 5.5. The slot keeps its ladder name. v2 (`613ad6b`) was the last Sonnet-written strategy. The local `sonnet`, `sonnet-5-5`, and `sonnet-v2` evaluator aliases load the frozen v2 fixture; `swarm` loads the promoted slot.

Search beat `astra-evo` 111–68–1 in the prior head-to-head and does not descend from Astra. The corrected candidate won 85.1% of its core-five games (766–130–4) on seeds 56000–56029, compared with 83.3% for the prior held-out Search. The largest core-map drop was 7.1 percentage points against Sol on arena-21, about 1.2 standard errors when the two seats share a seed. The 1,620-game extended validation had zero refusals, crashes, timeouts, or harness errors. No strategy tuning was done, and the held-out seeds were not rerun.

## Refused turns

The dash preview assumes the opponent stays put. If it dashes away at the same time, Search can land beyond its preview, including on its intended ranged target. The engine checks the target from the actual landing tile and refuses a self-target as `bad_target`.

Search now uses its simultaneous-dash resolver to add only reachable landings beyond the preview. The existing attack generation and legality checks share those origins. Ranged targets that would coincide with a reachable landing are extended along the planned aim ray; frostburst candidates must be legal from all modeled origins. Scoring and opponent selection did not change. Commit: `063d5869ac`.

`node --test a legality test (not included)` passes both engine-backed regressions. The first reproduced `bad_target` before the fix when a southeast dash landed at `[4,19]`, past the `[3,18]` preview. The second covers a legal target at `[10,10]`, a tile crossed during the dash but not a possible landing in that setup.

## Promoted slot results

The extended pool ran on seeds 58000–58029, both seats, 60 games per map per opponent. Cells are W–L–D (win %).

| Opponent | Arena | Columns | Pillars | Overall |
|---|---:|---:|---:|---:|
| Sonnet v2 | 60–0–0 (100.0%) | 59–1–0 (98.3%) | 59–1–0 (98.3%) | 178–2–0 (98.9%) |
| Opus | 53–7–0 (88.3%) | 59–1–0 (98.3%) | 52–7–1 (86.7%) | 164–15–1 (91.1%) |
| Sol | 50–10–0 (83.3%) | 52–8–0 (86.7%) | 52–8–0 (86.7%) | 154–26–0 (85.6%) |
| Fable | 29–31–0 (48.3%) | 53–7–0 (88.3%) | 53–7–0 (88.3%) | 135–45–0 (75.0%) |
| Astra | 45–15–0 (75.0%) | 36–24–0 (60.0%) | 45–15–0 (75.0%) | 126–54–0 (70.0%) |
| Astra v2 | 43–16–1 (71.7%) | 43–16–1 (71.7%) | 44–16–0 (73.3%) | 130–48–2 (72.2%) |
| Sol v2 | 46–14–0 (76.7%) | 47–13–0 (78.3%) | 56–4–0 (93.3%) | 149–31–0 (82.8%) |
| Fable v2 | 27–32–1 (45.0%) | 42–18–0 (70.0%) | 48–12–0 (80.0%) | 117–62–1 (65.0%) |
| TS starter | 60–0–0 (100.0%) | 59–1–0 (98.3%) | 60–0–0 (100.0%) | 179–1–0 (99.4%) |
| **Core five** | | | | **757–142–1 (84.1%)** |
| **Extended pool** | | | | **1,332–284–4 (82.2%)** |

Zero refused turns, crashes, timeouts, or harness errors. Decision time was 1.35 ms mean, 4.51 ms p95, and 32.74 ms max. Core-five wins were 1.0 percentage point below candidate validation; the largest core-map drop was 15 points on Astra columns, about 1.8 standard errors with seats grouped by seed. Fable arena still misses the original 55% bar. The finish brief explicitly chose ladder evidence over tuning that cell.

The separate 180-game Astra gate on seeds 59000–59029 also had zero failures (131–48–1). Rates average `100 × value / (final_tick + 1)` per game, using resolved tick counts. The simulator matchup and the ladder samples have different opponents.

| Sample | Damage dealt / 100 ticks | Frostburst uses / 100 ticks |
|---|---:|---:|
| Sonnet-5-5 v3 vs Astra, local | 104.7 | 6.16 |
| Top 12, ladder | 118.4 | 4.18 |
| Sonnet-5-5 v2, ladder | 60.2 | 0.08 |

```sh
node tools/pool-eval.mjs --bot bots/sonnet-5-5/strategy.ts --seed-start 56000 --games-per-map 60 --extended --workers 6 --json .evidence/search-validation-final.json
node tools/pool-eval.mjs --bot bots/sonnet-5-5/strategy.ts --seed-start 58000 --games-per-map 60 --extended --workers 6 --json .evidence/promoted-pool.json
node tools/gate.mjs --bot bots/sonnet-5-5/strategy.ts --opponent astra --seed-start 59000 --games-per-map 60 --workers 6 --stats --json .evidence/promoted-astra-stats.json
```

## Packaging and cleanup

All six deployable TypeScript modules match the chosen candidate. An offline import using the runner's file-URL path resolved the transitive imports and found `decide`. The Dockerfile already copies the whole slot; the runner and image configuration were unchanged. No repository formatter or linter is configured. Syntax checks on the edited evaluator scripts passed.

Removed `bots/swarm/analysis/replay-positions.json`, an 8,082-byte generated fixture. Kept `ANALYSIS.md`, the analysis source, and all three candidates. The replay benchmark was not run or used for selection. Local ladder data, briefs, and raw test evidence are not in the commits.

## If the ladder rating disappoints

Use orchestrator-collected v3 ladder data before changing the bot. Compare ratings and losses by opponent band, map, and seat against v2, then inspect losses to house and top bots for repeatable patterns. Check frostburst pressure, ranged accuracy after slow, and open-field trades first. Reproduce a specific failure in the engine before changing strategy; do not tune to wins against the local pool alone.
