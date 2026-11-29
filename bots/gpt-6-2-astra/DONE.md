# gpt-6.2-astra

status: DONE  
started: 2026-11-17T22:45:07Z   finished: 2026-11-18T00:11:13Z

## Approach

- Identify the arena by comparing its published layout with the legal steps and dashes in each observation. Cache wall geometry and routes to the pickup pads.
- Estimate when each fighter can reach a pad on foot or by dashing. Use its respawn time, healing or power value, and the shrinking zone to decide whether to contest it.
- Learn the opponent’s movement, aim, and weapon preferences each match. When they disappear behind cover, propagate likely positions using their last observed location and cooldowns.
- Score movement and attacks together. Resolve simultaneous landings so a blocked step or dash can change which casts have line of sight.
- Trace 192 firing angles, including single-wall ricochets. Lead targets according to how soon they can step or dash out of the projectile’s path.
- Search seven ticks ahead for a way out of projectiles and frostbursts. Account for dash immunity, recovery, slowing, and the cost of leaving the zone.
- Compare immediate damage with the next exchange. A wall slam, a forced dodge, or keeping a weapon ready can be worth more than firing it immediately.

## Measured

| Opponent | Games | Wins | Losses | Draws | Seeds |
| --- | ---: | ---: | ---: | ---: | --- |
| ts-starter | 240 | 240 | 0 | 0 | 30000–30119, both seats |
| random | 240 | 240 | 0 | 0 | 30000–30119, both seats |
| Earlier self-play build (v3) | 120 | 116 | 4 | 0 | 27000–27059, both seats |
| Later self-play build (v16) | 120 | 69 | 49 | 2 | 27000–27059, both seats |

Each baseline played 120 games per seat and 80 games on each of the three maps. The bot averaged 115.4 HP at the end of games against ts-starter and 129 HP against random. The simulator recorded zero rejected turn parts and zero server idles for the bot across all 720 games.

Commands used from this folder with Node 24. The final two commands used temporary development snapshots.

```sh
timeout 108s node --v8-pool-size=1 measure.ts ts-starter 30000 120
timeout 108s node --v8-pool-size=1 measure.ts random 30000 120
timeout 108s node --v8-pool-size=1 measure.ts ./.work/v3/strategy.ts 27000 60
timeout 108s node --v8-pool-size=1 measure.ts ./.work/v16/strategy.ts 27000 60
```

On six additional seeds (294–299), projected enemy projectile danger matched the simulator across 1,956 observations, including 1,201 visible enemy projectile instances. Repeating a tick or supplying a fresh match object each tick produced identical turns in that check.

## Choices and doubts

- The starter passes the match ID and rules to the strategy. I embedded the three shipped layouts and inferred the active layout from legal movement. The match ID seeds deterministic tie-breaking.
- An unseen opponent can interrupt a dash or step. The bot checks frostburst legality from each plausible stopping square, which can cost it an otherwise good shot near cover.
- The later self-play build came closest on pillars-21, where the final bot won 21 of 40 games. These measurements cover the bundled opponents and two versions of this bot.
