# claude-opus-5-5
status: DONE
started: 2026-11-17T22:44:21Z   finished: 2026-11-17T23:36Z
## Approach
Each tick the bot scores every legal movement (stay, each step, each dash) and fires the best attack
from that movement's end tile. The score is built from five things:
- Certain damage from `danger`. Future hits count as escapable only if a step or dash is available by their tick.
- The enemy's next shot or repulsor, from tracked enemy cooldowns: weapons from `attack` events, the step
  from position changes (+2 when slowed), the dash from `dash_cooldown`. The model allows for the enemy
  stepping or dashing closer first, my own frozen tick after a dash, and slam risk (a shove that ends in a wall).
- Preferred range, set by the cooldown race: about 5 while the enemy's shot is up (6.5 if its dash is
  also up), 2 while its shot is down and mine is ready, 4 otherwise.
- Zone, mobility, pickups and search, all using BFS path distances on the identified map.
- Attack value. A shot is worth full value only when the enemy can't step or dash off the line before it
  lands. Dodgeable shots fire during a short learning phase, then only if the measured hit rate justifies them.
  Frostburst needs the enemy's dash to be down for 5 or more ticks. Repulsor is worth more when the shove slams.
The match object only carries `{id, rules}`, so `maps.ts` holds the three shipped maps (static data
copied from the simulator). The bot works out which map it is on from the legal moves and dashes it sees.
The biggest gains came from fixing the threat model (the enemy closing in before firing, slams, recovery
after a dash), a heavy dash penalty, and holding fire on low-odds shots.

## Measured
All games are on the shipped rules with maps rotating by seed (seed mod 3). Each seed is played twice, my
bot as fighter 1 and then as fighter 2. Harness: `run-sim.mjs` in this folder (self-play mode of
`vendor/victris/sim/arena-sim.mjs`, with the built-in `ts-starter` / `random` bots in the other seat).

| opponent | games | wins | losses | draws | seeds |
| --- | --- | --- | --- | --- | --- |
| ts-starter | 200 | 166 | 34 | 0 | 1..100, both seats |
| random | 200 | 200 | 0 | 0 | 1..100, both seats |
| ts-starter, random openings (OPEN=1) | 200 | 162 | 37 | 1 | 1..100, both seats |

command used:
```
node run-sim.mjs ./strategy.ts ts-starter 1 100
node run-sim.mjs ./strategy.ts random 1 100
OPEN=1 node run-sim.mjs ./strategy.ts ts-starter 1 100
```
(run from `bots/opus-5-5`, Node v24.22.3; `.ts` is loaded through Node's built-in type stripping.)

By map against ts-starter (plain seeds): arena-21 66-0, pillars-21 66-0, columns-21 34-34.

## Choices and doubts
- **Plain seeds give only 6 distinct games against the starter.** Both bots are deterministic, and the seed
  only picks the map and the spawn side, so seeds 1..100 replay the same 6 games. Every loss in the plain
  run is one columns-21 game, repeated 34 times. For variety I added `OPEN=1`: both fighters play a seeded
  random opening of 0 to 15 ticks, tied to the seat so the two seat orders get the same opening. All my
  tuning used that mode. Its 200-game result against the starter is the third table row.
- **columns-21 against the starter is the weak spot**, about a coin flip (games end within a few hp
  either way). Arena and pillars are near-certain wins.
- **Self-play ladder (OPEN=1, 30 to 100 seeds × 2 seats per run, so about ±7% noise).** After a
  harness bias fix, identical bots score 99-99. Final vs v8: 43-42-15 (50 seeds × 2). v7 vs v5: 94-6
  (50 seeds × 2). Earlier versions
  are kept as `v1.ts` to `v8.ts`; `v9-tunable.ts` is the final logic with constants that can be
  overridden for sweeps.
- **The bots don't rank in a line.** Holding all low-odds fire (v7) beat my earlier versions badly but
  only split with the starter. Extra frostbursts while the enemy's dash is nearly back crush the starter
  (70-0) but lose to patient bots. I chose robustness against careful bots: dodgeable shots are gated by
  a learned hit rate, and low-tier frostbursts are disabled (`LOW_PAY = 99`; the payoff-gating code stays
  but is off). I'm unsure this is the best trade for a field that includes starter-like bots.
- **My ray tracing is a sampling approximation of the engine's line test.** Grazing corners may
  occasionally be judged wrong. Bank shots are not used.
- **Enemy cooldowns are inferred, not observed.** A shot fired from the fog is missed; the enemy is
  then assumed ready, which is the safe default.
- Helper files in this folder: `maps.ts` is imported by `strategy.ts`. `run-sim.mjs`, `diag.mjs`,
  `trace.mjs`, `shots.mjs`, `dbg.mjs` and `pool.sh` are test tools only, not loaded at play time.
- `strategy.ts` keeps the starter's exports (`Observation`, `Turn`, `Match`, `decide(obs, match)`).
  The interfaces gained optional fields only. Per-match memory sits in a `WeakMap` keyed by the match
  object, which `bot.ts` keeps for the whole match.
