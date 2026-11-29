# opus-5-5: v3 candidate vs live v2

Verdict: the candidate clears the ship bar. 90.8% against live over the 504 held-out games (bar
55%), pool score 76.8% against live's 31.3%, and no refused turns, crashes or timeouts for the
candidate in any run. One timing target was missed: decide() max (973 ms against 450 ms) on a box
at load average 15-17 on 8 cores; see "Timing".

Candidate = `bots/opus-5-5` after `out/patch.diff`. Live = the `base` commit, copied to
`bots/opus-5-5-live/` for the runs. Simulator 0.88.0, both seats. `--workers 4` for the 504-game
run and 2 x 2 for the pool (the task prompt allowed 4; the brief says 2).

## Final check, held-out seeds 50000-50083

| scope | games | W-L-D | score % |
|---|---|---|---|
| ALL | 504 | 456-45-3 | **90.8** |
| arena-21 | 168 | 146-21-1 | 87.2 |
| columns-21 | 168 | 165-3-0 | 98.2 |
| pillars-21 | 168 | 145-21-2 | 86.9 |

## Pool check, held-out seeds 60000-60007, 48 games per opponent

| opponent | candidate W-L-D | candidate % | live W-L-D | live % |
|---|---|---|---|---|
| gpt-6-2-astra | 43-5-0 | 89.6 | 15-33-0 | 31.3 |
| gpt-6-2-sol | 45-3-0 | 93.8 | 32-16-0 | 66.7 |
| fable-5-2 | 36-11-1 | 76.0 | 6-42-0 | 12.5 |
| sonnet-5-5 (IGD-Neon) | 23-25-0 | 47.9 | 7-41-0 | 14.6 |
| **pool (192 games)** | 147-44-1 | **76.8** | 60-132-0 | **31.3** |

Against IGD-Neon itself the candidate is level (47.9% over 48 games, 55.4% over 120 dev games):
it is Neon's core, so the gain over Neon shows against the other bots, mostly fable.

Hygiene, candidate, all five runs: refused 0, crashes 0, timeouts 0, harness errors 0.
The live bot (as bot B in the 504-game run) had 1 timeout, on columns-21 seed 50080.

## Timing (decide(), candidate)

| run | mean ms | p95 ms | max ms | ticks |
|---|---|---|---|---|
| 504 games vs live | 10.96 | 55.51 | **973.40** | 235,493 |
| pool vs astra | 17.16 | 80.83 | 428.38 | 7,821 |
| pool vs sol | 17.64 | 85.91 | 480.81 | 5,912 |
| pool vs fable | 16.21 | 82.76 | 433.35 | 10,823 |
| pool vs IGD-Neon | 14.16 | 74.85 | 695.27 | 16,509 |
| target | 60 | 200 | 450 | |

Mean and p95 are inside the targets. Max is not: 14 of the 504 games had a candidate tick over
450 ms, and 5 of the 192 pool games. In the same 504-game run the live rule bot (mean 3.78 ms)
had 5 such games, a 1168 ms tick and the timeout above, so the box was stalling processes for
up to a second. One dev game with a 707 ms tick, replayed alone twice, peaked at 110 and 125 ms,
both inside the first 20 ticks (first-use compile). I could not verify the max target on a quiet
box. The search is bounded by fixed counts (12 x 10 matrix; two-ply on 4 x 4 cells, or all cells
on a map without walls); the 400 ms wall-clock stop is counted from decide() entry, checked per
cell of the two-ply stage, and keeps the values found so far.

## What changed (bots/opus-5-5)

1. The rule bot is replaced by IGD-Neon's look-ahead core from `bots/sonnet-5-5`: `sim.ts`
   (not published, see `bots/README.md`), `eval.ts`, `tracker.ts`, `geo.ts` (also not published) are byte-identical copies, `strategy.ts` is Neon's plus the
   stop timer, `maps.ts` is removed (unused). `decide(obs, match)` is still exported, no npm imports.
2. Shot rule loosened (`search.ts`, `generateMyActions`): lead shots are offered at both the tile
   the enemy reaches by walking on (corridor) and the tile that takes it toward its nearest pad
   (Neon offers one or the other), and the enemy's plain step onto each of those tiles is kept in
   the payoff matrix and in the probe set, so a lead shot can be valued.
3. Two-ply refinement covers the whole 12 x 10 matrix on a map without walls (arena-21); on maps
   with walls it stays at Neon's 4 x 4 (`CFG` in `search.ts`).
4. Wall-clock safety stop at 400 ms from decide() entry.
5. VERSION v2 -> v3. Nothing else: Neon's evaluation and frostburst behaviour are unchanged.

## The focus items, measured (pool runs, 192 held-out games each, same opponents and seeds)

| item | live opus | candidate |
|---|---|---|
| ranged shots per game | 7.8 (98.4% hit) | 14.5 (55.7% hit) |
| opponents' ranged hit rate against it | 23.0% | 41.0% |
| frostburst damage taken per game | 12.4 | 7.6 |
| HP healed per game (own / opponent) | 26.6 / 58.3 | 39.4 / 46.1 |
| game length, ticks | 367 | 213 |
| arena-21 vs fable, 16 dev games: time in centre 9x9 / in the 2 outer rows and columns | 34.2% / 7.0% | 60.6% / 1.2% |

Frostburst areas, the centre and healing come from the core (its escape-cost look-ahead, zone
and pad terms); I added no rule for them. Opponents hit the candidate more often than they hit
live opus (41% against 23%): it fights at closer range and ends games sooner. Against live opus
the candidate fires 24 shots a game at 26.8%.

## What I tried that did not work (dev seeds; vs IGD-Neon 120 games seeds 1000+, vs fable 72 games seeds 3000+)

| variant | vs IGD-Neon | vs fable | kept |
|---|---|---|---|
| IGD-Neon unchanged | 50 (itself) | 53-18-1, 74.3% | base |
| frostburst only while the enemy dash is down (the sonnet lab's change) | 74-45-1, 62.1% | 41-30-1, 57.6%; seeds 4000+: 45-27-0, 62.5% (Neon there 53-19-0, 73.6%) | no |
| frost gate + lead shots | 75-44-1, 62.9% | not run | no |
| frost gate + wider matrix 16 x 12 | 59-61-0, 49.2% | not run | no |
| frost gate + 16 x 12 matrix + two-ply 8 x 12 | 62-58-0, 51.7% | not run | no |
| frost gate + lead shots + full two-ply on every map | 64-56-0, 53.3% (arena 29-11, columns 19-21, pillars 16-24) | not run | arena only |
| frost gate + lead shots + full two-ply on arena | 79-41-0, 65.8% (arena games from the row above, walled-map games from the row "frost gate + lead shots") | 45-27-0, 62.5% | no |
| **lead shots + full two-ply on arena, no frost gate (shipped)** | 66-53-1, 55.4% | 63-8-1, 88.2% | yes |
| shipped + frostburst cooldown cost x2.2 | 63-55-2, 53.3% | 60-11-1, 84.0% | no |

- The frost gate is opponent-specific: about +12 points against IGD-Neon, about -14 against fable
  (74% -> 60% over 144 games on two seed sets; arena-21 alone, 72 games seeds 4000+: 61.1% gated
  against 70.1% ungated). I left it out. Fable and astra dash within 6 ticks of having a dash
  ready 69% of the time whether or not a frostburst lands on them (77-78% when one does); IGD-Neon
  47% either way. A gate that switches on per opponent is not built.
- A wider matrix (16 x 12) lost about 13 points against IGD-Neon with either two-ply width.
- On the walled maps, two-ply on 4 x 4 cells (50-30 over 80 games) beat none (42-38), 4 x 10
  (38-42) and the whole matrix (35-45). On arena-21 the whole matrix beat 4 x 4: 79.4% against
  66.3% over 80 games on seeds 2000+ (with the frost gate on in both).
- Not tried: a centre term and a pad-timing term (both lost in the sonnet lab), modelled enemy
  lead shots, a first-ticks warm-up search, a lower wall-clock stop.
- Straight port, no changes, vs live on dev seeds 1000+: 44-4-0, 91.7% over 48 games.

## Files
- `out/patch.diff`: `git diff base -- bots/opus-5-5` (applies to `base` and reproduces the candidate).
- `out/gate-final.json`, `out/pool-cand-<opponent>.json`, `out/pool-live-<opponent>.json`.
- Dev logs and the lab scripts (`lab/*.sh`, `lab/*.mjs`, `bots/var-*`) stay in the lab folder, not in out/.
