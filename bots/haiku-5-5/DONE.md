# claude-haiku-5-5
status: DONE
started: 2026-11-17T22:44:23Z   finished: 2026-11-17T22:59:48Z

## Approach
The starter's movement (danger dodging, zone, pickups, search) with two changes, both measured.
Fight from 3 tiles instead of 5: the bot approaches to 3 and then holds, trading shots. At 5 it
was about even with the starter (92-108 on seeds 1-200); at 3 it won 163-0 with 37 draws. Ranged
shots lead the target by its last-tick displacement over the shot's flight time
(ceil(d/2)-1 ticks), because the starter's aim at the current tile misses a moving fighter. Only
the last tick's displacement helps; a 2-3 tick average was worse. Per-match enemy memory sits in a
WeakMap keyed by the match object. The exported `decide`, `Turn`, `Match` and `Observation` match the starter.

## Measured
| opponent | games | wins | losses | draws | seeds |
| ts-starter | 200 | 163 | 0 | 37 | 1-200 |
| ts-starter | 200 | 165 | 0 | 35 | 401-600 (held out) |
| random | 200 | 200 | 0 | 0 | 1-200 |
| random | 200 | 200 | 0 | 0 | 401-600 (held out) |

Seats: even seeds put this bot in seat 1, odd seeds in seat 2, so each seat plays 100 of each 200.
Earlier version `versions/v0-starter-copy.ts` (the starter's strategy, unchanged) against this bot:
163-0-37 on seeds 1-200, the same as the starter, since v0 is the starter. Seeds 201-400 were
also run as a check during tuning (166-0-34 vs starter).

command used: `cd bots/haiku-5-5 && node tools/arena.mjs --opp ts-starter --from 1 --n 200 && node tools/arena.mjs --opp random --from 1 --n 200`
(held out: `--from 401 --n 200`; the runner is `tools/arena.mjs`, it loads `strategy.ts` and the vendored `sim/arena-sim.mjs`)

## Choices and doubts
- **Draws are counted as neither win nor loss.** Almost all are `all_dead` at tick 410, both fighters dying on the same tick. I don't know how the ladder scores draws, so the 163-0 headline may read differently there.
- **Tuning used seeds 1-200**, the same seeds I report. The held-out block 401-600 (165-0-35) matches, so the numbers are not much overfitted, but 1-200 is somewhat optimistic.
- **Ruled out, measured on seeds 1-200 vs starter:** fighting range 1 (170-30-0), 2 (104-30-66), 4 (60-108-32); firing ranged only when the enemy just moved or can't dash (0 wins, all gates); frostburst without the enemy-dash-cooldown condition (74-126); dodge trigger window 1 or 4 (103-97 and 126-74; the starter's 0-2 is best); velocity window 2, 3 or 6 (worse than 1); lead 0 or 0.5 (much worse; 1, 1.5 and 2 are identical).
- **Not verified:** I did not run `bot.ts` against a live or local server. The file has no imports, uses only the exported names, and loads under Node 24 type stripping in the simulator. I had no `tsc` to type-check it.
- **Helper files in this folder:** `tools/arena.mjs` (the runner) and `versions/` (v0 starter copy, v1 this bot, v1a the same with range 5). These are not part of the bot.
- **Shot-hit rate is still low.** The ranged shot hits about 13-30% of the time in the games I looked at, because the starter dodges. I didn't find a cheap gate that helps.
