# Sonnet-5-5 ladder slot

Starting with v3, this slot (now named **IGD-Neon** on the ladder) runs a strategy written by an Antigravity swarm on Gemini 4 Neon, not by Sonnet 5.5.

v2 (`613ad6b`) was the last version written by Sonnet 5.5.

See the [swarm project handoff](../../notes/igd-neon-v3.md) for the strategy selection and evaluation results.

v4 is v3 with one set of fixes (exact projectile paths, legal turns no longer stripped, opponent cooldowns inferred in fog, no lead shots at opponents who cannot move). See the [v4 handoff](../../notes/igd-neon-v4.md) for the analysis of v3's ladder games and the test results.

v6 replaces v5 (v4 plus a 9-line timing and frost change in `search.ts`) with a new version built from v4 by an Antigravity `/swarm` run (coordinator on Gemini 4 Neon XHigh, four workers on Gemini 4 Hydrogen High), using a data pack of IGD-Neon's games and the games of the nine bots above it in The Turing Pit league. It searches deeper (simultaneous-move Nash to depth 2, selective depth 3 and 4) on a zero-allocation simulator. See the [v6 handoff](../../notes/igd-neon-v6.md) for the test results.
