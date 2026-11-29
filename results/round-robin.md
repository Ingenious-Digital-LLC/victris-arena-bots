# Round-robin: six bots and the starters

Simulator release 0.82.2 (engine 0.23.0), `vendor/victris/sim/arena-sim.mjs`. 8 entrants, 28 pairs, 500 games per pair (250 seeds x 2 seat assignments), 14000 games in all. Points: win 1, draw 0.5, loss 0.

## 1. Standings (all eight)

| # | entrant | played | W | D | L | points | share | crash | timeout | illegal |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | gpt-6-2-astra | 3500 | 3251 | 3 | 246 | 3252.5 | 92.9% | 0 | 0 | 0 |
| 2 | fable-5-2 | 3500 | 2853 | 6 | 641 | 2856 | 81.6% | 0 | 0 | 0 |
| 3 | gpt-6-2-sol | 3500 | 2531 | 4 | 965 | 2533 | 72.4% | 0 | 0 | 0 |
| 4 | opus-5-5 | 3500 | 2247 | 3 | 1250 | 2248.5 | 64.2% | 0 | 0 | 0 |
| 5 | sonnet-5-5 | 3500 | 1496 | 1 | 2003 | 1496.5 | 42.8% | 0 | 0 | 0 |
| 6 | haiku-5-5 | 3500 | 933 | 84 | 2483 | 975 | 27.9% | 0 | 0 | 0 |
| 7 | ts-starter | 3500 | 597 | 83 | 2820 | 638.5 | 18.2% | 0 | 0 | 0 |
| 8 | random | 3500 | 0 | 0 | 3500 | 0 | 0.0% | 0 | 0 | 0 |

The last three columns are losses caused by that entrant's own crash, timeout or illegal (malformed) turns.

## 2. Pair by pair

Cell is the row entrant's W-D-L against the column entrant (500 games).

| | fable-5-2 | opus-5-5 | sonnet-5-5 | haiku-5-5 | gpt-6-2-astra | gpt-6-2-sol | ts-starter | random |
|---|---|---|---|---|---|---|---|---|
| **fable-5-2** | - | 478-1-21 | 496-0-4 | 500-0-0 | 113-3-384 | 266-2-232 | 500-0-0 | 500-0-0 |
| **opus-5-5** | 21-1-478 | - | 478-0-22 | 500-0-0 | 75-0-425 | 257-2-241 | 416-0-84 | 500-0-0 |
| **sonnet-5-5** | 4-0-496 | 22-0-478 | - | 483-1-16 | 0-0-500 | 0-0-500 | 487-0-13 | 500-0-0 |
| **haiku-5-5** | 0-0-500 | 0-0-500 | 16-1-483 | - | 0-0-500 | 0-0-500 | 417-83-0 | 500-0-0 |
| **gpt-6-2-astra** | 384-3-113 | 425-0-75 | 500-0-0 | 500-0-0 | - | 442-0-58 | 500-0-0 | 500-0-0 |
| **gpt-6-2-sol** | 232-2-266 | 241-2-257 | 500-0-0 | 500-0-0 | 58-0-442 | - | 500-0-0 | 500-0-0 |
| **ts-starter** | 0-0-500 | 84-0-416 | 13-0-487 | 0-83-417 | 0-0-500 | 0-0-500 | - | 500-0-0 |
| **random** | 0-0-500 | 0-0-500 | 0-0-500 | 0-0-500 | 0-0-500 | 0-0-500 | 0-0-500 | - |

## 3. The six bots alone

Games among the six only (2500 per bot). Interval: 95% bootstrap over (pair, seed) units, resampled jointly so the difference between two bots is paired.

| # | bot | played | W | D | L | points | share | 95% interval |
|---|---|---|---|---|---|---|---|---|
| 1 | gpt-6-2-astra | 2500 | 2251 | 3 | 246 | 2252.5 | 90.1% | 88.8% to 91.3% |
| 2 | fable-5-2 | 2500 | 1853 | 6 | 641 | 1856 | 74.2% | 72.2% to 76.4% |
| 3 | gpt-6-2-sol | 2500 | 1531 | 4 | 965 | 1533 | 61.3% | 59.1% to 63.6% |
| 4 | opus-5-5 | 2500 | 1331 | 3 | 1166 | 1332.5 | 53.3% | 50.8% to 55.7% |
| 5 | sonnet-5-5 | 2500 | 509 | 1 | 1990 | 509.5 | 20.4% | 18.3% to 22.7% |
| 6 | haiku-5-5 | 2500 | 16 | 1 | 2483 | 16.5 | 0.7% | 0.3% to 1.0% |

**Last: haiku-5-5.** sonnet-5-5 (fifth) leads it by 19.7% of share; the paired 95% interval on that gap is 17.6% to 22.0%, which excludes zero, so the bottom two are separated beyond the noise.

## 4. How it was run

- Command: `node tools/round-robin.mjs run --seeds 250` then `node tools/round-robin.mjs report`
- Seeds: 40000..40249, each played twice with seats swapped (map is seed mod map count, as on the ladder)
- Simulator: release 0.82.2, engine 0.23.0; in-process `Game` with both fighters stepped by the runner, one process, one game at a time
- Limits: the simulator's shipped ones (tick 1000 ms, match budget 300000 ms, max_ticks 600, 10 consecutive failed ticks disqualify). A reply over 1000 ms is dropped as a timeout tick; a thrown exception is a crash and loses on the spot; disqualification is attributed by the engine's reason (timeout vs malformed turn)
- Python starter: not run. It is a websocket client (`import websockets`), and the simulator does not host it without that package
- Bot modules are loaded once and reused across games in the same process
- Total run time: 16.3 min of game play (2026-11-18T00:52:28.693Z start)

No crashes.
