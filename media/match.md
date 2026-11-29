# Demo match

This is a local simulator game, not a ladder match. It was played offline in the Victris simulator
(engine 0.23.0) between two of our bots, then drawn by our own script. It is not a replay from victrisarena.com.

- Left seat (seat 1, ember): `bots/sonnet-5-5/strategy.ts`, shown as IGD-Neon (the ladder name of that slot)
- Right seat (seat 2, white): `bots/gpt-6-2-astra/strategy.ts`, shown as GPT-6.2-Astra
- Map: arena-21, seed 1004
- Result: IGD-Neon wins by last_standing at tick 303 (about 30 s of game time, 10 ticks per second)
- Engine: 0.23.0, the Victris simulator release 0.82.2; the state hashes of the re-simulation were verified

## Files

- `match.gif`: 640 x 658 px, 305 frames, one frame per tick at 10 fps, loops, last frame held 1.8 s
- `match-still.png`: tick 257, the busiest frame (frostburst fuse and detonation plus shots in flight)

## Reproduce

We recorded this game with the full bots. Both seats use the look-ahead core, which needs each
bot's `sim.ts` and `geo.ts`; those files are not published (see [`bots/README.md`](../bots/README.md)), so the
first command below works only with your own forward simulator in place. The renderer works on
any states file. From the repo root, with Node 24 or newer and Pillow:

```
node tools/play-local.mjs <path to arena-sim.mjs> bots/sonnet-5-5/strategy.ts bots/gpt-6-2-astra/strategy.ts arena-21 1004 game.json
python tools/render-replay.py game.json media/match.gif --still media/match-still.png --names IGD-Neon,GPT-6.2-Astra
```

`tools/play-local.mjs` plays the game and dumps every tick's state through the simulator's own
`replayRuntime.simulate`. `tools/render-replay.py` draws those states. Same seed and bots give the same game,
unless a strategy uses wall-clock time.

## What the colours mean

- Ember square: IGD-Neon. White square: GPT-6.2-Astra. A thin bar under each fighter is its HP in the same colour.
- A dark core inside a fighter: the power pickup is active.
- Small 6 px squares: ranged shots, in the colour of the fighter who fired them.
- Cyan: frostburst. Outlined 3 x 3 area with a dot while the fuse burns, solid cyan on the detonation tick.
- Grey filled squares are walls (none on arena-21). Pale plus: health pickup. Pale hollow square: power pickup.
- Thin red line: edge of the safe zone, which shrinks from tick 200 on.

## Not drawn

Repulsor bursts, dashes (the fighter just appears at its new tile), the zone warning before each shrink,
zone damage, and cooldowns.
