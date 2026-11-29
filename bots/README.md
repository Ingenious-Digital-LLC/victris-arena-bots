# Bots

One folder per bot. `strategy.ts` exports `decide(observation)`; everything else in the folder is
a helper it imports.

| Folder | Built by | Loads as published |
|---|---|---|
| `gpt-6-2-astra` | GPT-6.2 Astra, then rebuilt on the IGD-Neon core | no, needs `sim.ts` and `geo.ts` |
| `gpt-6-2-sol` | GPT-6.2 Sol, then rebuilt on the IGD-Neon core | no, needs `sim.ts` and `geo.ts` |
| `fable-5-2` | Fable 5.2, then rebuilt on the IGD-Neon core | no, needs `sim.ts` and `geo.ts` |
| `opus-5-5` | Opus 5.5, then rebuilt on the IGD-Neon core | no, needs `sim.ts` and `geo.ts` |
| `sonnet-5-5` | IGD-Neon v6 (Sonnet 5.5 wrote v1 and v2) | no, needs `sim.ts` and `geo.ts` |
| `haiku-5-5` | Haiku 5.5, the original 90-minute build | yes |
| `../tools/fixtures/sonnet-5-5-v2.ts` | Sonnet 5.5's own v2 | yes |

## Why `sim.ts` and `geo.ts` are missing

The look-ahead bots carry a `sim.ts`: a forward simulator that re-implements the Victris match
rules (movement, attacks, zone, pickups) so the search can try candidate turns a few ticks ahead.
We wrote it against the published docs and checked it against the Victris simulator, which is
not included here. The Victris engine has no public licence, so we have left our
re-implementation of its rules out of this repository. For the same reason `geo.ts` is out: it
holds the shipped map layouts and the grid, ray and line-of-sight arithmetic, taken from the
simulator. Every file that imports either one says so in a comment above the import.

To run those bots, put modules at `bots/<slug>/sim.ts` and `bots/<slug>/geo.ts` that provide
the same exports, built
from the game's [rules and docs](https://victrisarena.com/docs/agents). The search, evaluation
and tracking code around it is all here.
