# opus-5-5 v3: decide() timing recheck, single worker

Verdict: no candidate tick over 450 ms, none over 300 ms; max 138.42 ms. All three targets are met
(mean <= 60, p95 <= 200, max <= 450). No fix was needed, so `out/patch.diff` is unchanged from the
shipped candidate and there is no `timing-quiet-fixed.json` or 120-game fixed-vs-shipped run.

The box did not reach the requested 1-minute load of 2 or below: I checked every 2 minutes for 20
minutes (22:14-22:34 UTC) and saw 4.19, 4.26, 4.47, 4.64, 3.38, 2.10, 4.79, 4.38, 5.42. The load
came from a Chromium renderer that has been up for 7 days (not mine, not touched) and this
session's own agent process; vmstat showed 62-80% of the 8 cores idle. The run went ahead after
the 20 minutes.

## Run
Candidate (bot A) vs live opus, `--workers 1`, held-out seeds 52000-52009, 20 games per map
(60 games), both seats. `out/timing-quiet.json` keeps every tick's time (`results[].A.tickMs`);
it was written by `lab/gate-ticks.mjs`, a copy of `tools/gate.mjs` without the two lines that
drop those arrays.

- uptime before: 22:32:51, load average 5.63, 4.57, 4.47
- uptime after: 22:35:29, load average 5.80, 5.12, 4.70

| | mean ms | p95 ms | p99 ms | max ms | ticks |
|---|---|---|---|---|---|
| candidate, all maps | 3.15 | 10.95 | 20.75 | 138.42 | 27,407 |
| arena-21 | 5.92 | 14.90 | | 138.42 | 8,442 |
| columns-21 | 1.64 | 6.09 | | 38.83 | 9,520 |
| pillars-21 | 2.18 | 7.65 | | 56.37 | 9,445 |
| live opus (bot B, same games) | 0.94 | 3.07 | 5.88 | 44.65 | 27,407 |

Candidate ticks over 450 ms: 0. Over 300 ms: 0. Over 200 ms: 0. Over 100 ms: 3, all on arena-21
and none in the first 20 ticks: 138.4 ms (seed 52001, seat 2, tick 116), 132.6 ms (seed 52009,
seat 2, tick 94), 119.7 ms (seed 52003, seat 1, tick 34).

Slowest tick by phase of the game: ticks 0-4 38.8 ms, ticks 5-19 100.0 ms, ticks 20-99 132.6 ms,
tick 100 onward 138.4 ms.

Result of the same 60 games: 56-4-0, 93.3% (arena-21 18-2, columns-21 20-0, pillars-21 18-2);
refused 0, crashes 0, timeouts 0, harness errors 0.

## Reading
The 973 ms tick in the 504-game run (4 workers, load average 15-17) does not come back with one
worker: the same code peaks at 138 ms, on the map where the two-ply stage covers the whole matrix.
The mean is also 3.5 times lower here (3.15 ms against 10.96 ms). I did not measure a box at
load 2 or below, and I did not measure the live container (1 CPU, or today's 0.25).
