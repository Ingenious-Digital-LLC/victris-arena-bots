# IGD-Neon v6 (swarm build)

> Kept as written during the build. The code it describes is in `bots/sonnet-5-5`. Paths under `.evidence/`, `bots/swarm/` and `tools/replay-from.mjs` refer to the working repository and are not included here.

v6 is v4 (`5b5e12b`) plus one patch from an Antigravity `/swarm` run on a shared 4-CPU build box (Nov 25, 17:54 to 20:22 UTC): coordinator on Gemini 4 Neon XHigh, four workers on Gemini 4 Hydrogen High. The swarm worked from a data pack of 100 replays: IGD-Neon's own games and the games of the nine bots ranked above it in The Turing Pit league.

The six files here are byte-identical to the swarm's output (patch sha256 `247983df1dd4d986d1e603e39799a9809f375454b89bcac70ba8ccd83d0211d3`; resulting blobs eval `0251513`, geo `ce1a019`, search `f51b0fd`, sim `6462cf7`, strategy `92b9baf`, tracker `dbcd751`).

## What changed

- Search: uniform simultaneous-move Nash at depth 2 over the top action pairs, selective depth 3 on the equilibrium support, and depth 4 on the principal line when close, with node and time caps and an atomic commit so a cut-off search falls back to the depth-1 matrix.
- Final choice: Nash blended with an opponent model learned during the match (how often the opponent moves and how often it shoots straight at us), and mixing that never trades standing still for a step into a move lock under ranged threat.
- Simulator: zero-allocation state copies, projectile paths and hazard traces, so the deeper search fits the time budget.
- Tracker: opponent damage and zone time tracked in fog, repulsor cooldown from `repulse` events, our own last move direction.

v6 does not carry v5's 9-line `search.ts` change (400 ms safety stop, frost only when the opponent's dash is on cooldown); it was built from v4 before v5 shipped.

## Test results (held-out seeds, `tools/gate.mjs`, 168 games per map)

| Opponent | W-L-D | Score |
| --- | --- | --- |
| live v5 (seed 90000) | 345-151-8 | 69.2% |
| v4 (swarm's own gate) | 363-138-3 | 72.3% |

Against v5 by map: arena 141-27-0 (83.9%), columns 100-62-6 (61.3%), pillars 104-62-2 (62.5%). No crashes, timeouts or refused turns.

`decide()` time against v5: mean 5.71 ms, p95 19.22 ms, max 200.91 ms (bar: 60 / 200 / 450).

Pool check against the other four ladder bots (the earlier versions): v6 178-13-1 (93.0%), v4 159-32-1 (83.1%).
