# claude-sonnet-5-5
status: DONE
started: 2026-11-17T22:44:22Z   finished: 2026-11-17T22:55:17Z
## Approach
`strategy.ts` keeps the starter's exports (`Observation`, `Turn`, `Match`, `decide`), has no imports and no I/O.
- Close to range 1. A shot at distance <= 2 lands the tick it is sent, so only a mover escapes it.
- Each tick every option (stay, each step, each dash) is scored and the best is played. Penalties: tiles in
  `danger` (this tick, next tick, 2-3 ticks out), frostburst squares exploding within 7 ticks (leave at once, a
  slowed step costs 4), outside the zone, and tiles on the enemy's likely aim line when its ranged may be ready.
- The enemy's ranged and repulsor cooldowns are tracked from its `attack` events.
- Walls are learned from steps `moves` omits (an orthogonal gap is a wall, a diagonal gap with both neighbours open
  is a wall). This is used to avoid standing where an enemy repulsor would slam us, and to fire our own repulsor when
  it slams the enemy or when ranged is on cooldown (a plain shove only pushes the enemy out of our instant range).
- Attacks fire from the tile the move ends on: repulsor / frostburst / ranged, with a one-tick lead when the enemy is
  4+ tiles away and moving. Pickups and the zone are handled as in the starter.
- Small seeded score noise (seeded from `match.id`) so the bot is not a fixed pattern.
## Measured
| opponent | games | wins | losses | draws | seeds |
| ts-starter | 400 | 393 | 7 | 0 | 1000..1199, each seed twice, bot in seat 1 then seat 2 |
| random | 400 | 400 | 0 | 0 | 5000..5199, same |
command used: `node tools/run.mjs strategy.ts ts-starter 400 1000` and `node tools/run.mjs strategy.ts random 400 5000`
(`tools/run.mjs <botA> <botB> <games> <seed0>` plays seed0+floor(i/2), the bot in seat 1 on even i, using `HOUSE_BOTS` from the vendored simulator.)
Also vs earlier versions of itself (200 games, seeds 2000..): the final bot beat v1 (no wall learning, always-repulse) 152-48 and
v6 (distance weight 12) 128-65 with 7 draws. Versions are in `tools/`.
## Choices and doubts
- `Match` carries no map, so walls are learned in play, not read. Only orthogonal gaps and the corner-implied diagonal case are used; the map size is taken as `2 * zone.center`.
- The sim's bots are deterministic, so without noise 200 games collapse to six distinct games (3 maps x 2 seats). The noise (weight 6) fixes that for measurement and for play. Tuned on the distance weight (5) and noise (6) by sweeps of 200 games each; those are small samples and the tuning could be overfit to the starter and my own earlier versions.
- No opponent other than the starter, random and my own versions was available, so strength against unknown bots is untested. The ladder may hold bots that dodge better than the starter.
- Draws and timeouts: none seen except about 1% mutual kills.
- Per-tick cost is small (about 20 candidates, each with a 40-sample line test); not timed against a real socket.
- `tools/` holds my harness (`run.mjs`, `diag.mjs`, `trace.mjs`) and old versions; `strategy.ts` is self-contained.
