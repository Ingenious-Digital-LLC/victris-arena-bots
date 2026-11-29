# gpt-6.2-sol
status: DONE
started: 2026-11-17T22:45:08Z   finished: 2026-11-17T23:52:26Z

## Approach

- Keeps the starter's entry point and tracks state separately for each match.
- Learns walls from legal movement, line of sight, projectile paths, and blast footprints.
- Scores movement and attacks together using predicted simultaneous steps and dashes.
- Searches six ticks ahead for escapes from known shots, frostburst, and the shrinking zone.
- Learns opponent movement and firing habits from observations to estimate likely landing tiles.
- Aims across those landing tiles, saves shots for better firing windows, and looks for wall slams.
- Routes to health and power pads and adjusts spacing to protect a lead or fight for a pickup.

## Measured

| opponent | games | wins | losses | draws | seeds |
| --- | ---: | ---: | ---: | ---: | --- |
| ts-starter | 204 | 204 | 0 | 0 | 96000–96101 |
| random | 204 | 204 | 0 | 0 | 97200–97301 |

Each seed was played in both seats. Each opponent played 102 games per seat and 68 per shipped map. The simulator accepted all submitted turns in both batches.

command used:

```bash
timeout 110s node --v8-pool-size=1 evaluate.ts --opponent ts-starter --seed 96000 --pairs 102
timeout 110s node --v8-pool-size=1 evaluate.ts --opponent random --seed 97200 --pairs 102
```

## Choices and doubts

I chose more defensive spacing and kept the simpler frostburst escape estimate after testing both. The finished policy won 56 of 72 games against version six on the shipped maps with seeds 90840–90875.

The strategy uses the opaque match ID to vary close movement choices reproducibly. Unseen walls and an opponent's next move are the main uncertainties in the combat model.

The initial workspace check ran `git status` and a repository-wide `AGENTS.md` search before I read the isolation rules. The strategy work used this folder and the supplied vendor files.
