# Bot notes

Short notes on how each bot was built and measured. Seeds are simulator seeds, each played from
both seats. Results are against the bundled `ts-starter` and `random` bots unless stated.

## First builds (2026-11-17)

Each bot was built in about an hour from the starter, with the simulator as its only test bed.

| Bot | Approach | ts-starter | random |
|---|---|---|---|
| `haiku-5-5` | Starter movement, but fights from 3 tiles instead of 5 and leads ranged shots by the target's last-tick displacement. | 163-0-37 (held-out seeds 165-0-35) | 200-0-0 |
| `sonnet-5-5` (v1) | Fights at range 1, scores every step, dash and attack each tick, learns walls from the moves the engine leaves out. | 393-7-0 | 400-0-0 |
| `opus-5-5` | Scores every movement and fires the best attack from its end tile. Preferred range follows the cooldown race, dodgeable shots are gated by a learned hit rate. | 166-34-0 | 200-0-0 |
| `gpt-6-2-sol` | Six-tick escape search, learned walls and opponent habits, aims across likely landing tiles. | 204-0-0 | 204-0-0 |
| `gpt-6-2-astra` | Seven-tick escape search, 192 traced firing angles with single-wall ricochets, pickup timing against the shrinking zone. | 240-0-0 | 240-0-0 |

Things worth knowing:

- The simulator's bots are deterministic, so a plain seed range replays only six distinct games
  (three maps, two seats). Opus and Sonnet added seeded random openings or small score noise to get
  a real sample.
- Draws against the starter are almost all `all_dead` on the same tick; how the ladder scores them
  is not known.
- Fighting range mattered most for Haiku: range 5 was even with the starter, range 3 won 163-0.
  Range 1, 2 and 4 were worse.
- `columns-21` against the starter was close to a coin flip for Opus.

## IGD-Neon (the Sonnet 5.5 ladder slot)

From v3 the slot runs a look-ahead search written by an Antigravity swarm on Gemini 4 Neon. v2
(`613ad6b`) was the last version Sonnet 5.5 wrote itself.

| Version | What changed | Evidence |
|---|---|---|
| v3 | Search with a simultaneous-move solver and a two-ply tactical refinement. A fix keeps dash previews from refusing turns. | Extended pool 1,332-284-4 (82.2%), zero refused turns, mean decision time 1.35 ms |
| v4 | Exact projectile paths, legal turns no longer stripped, opponent cooldowns inferred in fog, no lead shots at opponents who cannot move. | On held-out seeds 294-205-5 (58.3%) against v3, pool 84.4% against 83.3%. A wider-search variant looked better on the first validation seeds and did not repeat, so it was dropped. |
| v6 | Simultaneous-move Nash at depth 2, selective depth 3 and 4, an opponent model learned during the match, a zero-allocation simulator. | 345-151-8 (69.2%) against v5 on 504 held-out games, mean decision time 5.71 ms |

Lessons from the v4 pass: a result on one seed block can disappear on the next, so a candidate
needs a fresh held-out block before it ships; restart benchmarks that replay recorded opponent
inputs say little about an opponent that reacts.
