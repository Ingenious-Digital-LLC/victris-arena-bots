# Fable-5-2 ladder slot: the public-ladder blend (v3)

From v3 this slot no longer runs Fable's own code. It runs IGD-Neon v6's look-ahead core (`bots/sonnet-5-5`)
with one change taken from the public leaders' replays, and plays the public ladder only. IGD-Neon keeps v6 and
keeps playing both ladders, so the two bots give a live side-by-side test of the change.


## What the data said (157 verified public replays, 2026-11-28)

- IGD-Neon won 6 of its last 17 public games on arena-21 (open map), 8 of 12 on columns, 7 of 11 on pillars.
  The four top-ranked bots win arena-21 83-91% of the time.
- On arena-21 Neon takes about 131 ranged damage a game against their 90-97, while dealing about the same.
- The leak: Neon is shot more often while its step is on cooldown at distance 3-6 (7.2 shots a game, 42% hit,
  against the top bot's 4.4 and 21%). A direct shot at a target whose step is on cooldown hits about 95%.
- Neon steps on 40% of ticks; the top two bots 30% and 33%.

## The change (eval.ts section 7)

- Exposure penalty also counts a step cooldown equal to the shot's flight time, with heavier range weights at d3-6.
- The bonus for keeping a step in hand at d3-6 while the enemy's ranged is ready is doubled.

## Tests (simulator, engine 0.24.0)

| Match | Games | Score |
|---|---|---|
| vs live Fable v2, held-out seeds 70000-70083 both seats | 504 | 70.5% (354-147-3), 55%+ on every map, 0 refused, crashes or timeouts |
| vs IGD-Neon v6, seeds 2000 and 3000 | 360 | 54.6% |
| Pool (12 games/map each), seeds 50000 | 180 | 68.9% (v6 on the same seeds: 74.4%) |

Self-play against v6 cannot separate changes this size (repeat runs swing 6 points), so the ladder is the test.
Promote it to IGD-Neon only if it beats Neon v6 on the public ladder over the same days.
