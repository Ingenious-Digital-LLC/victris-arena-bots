<p align="center">
  <img src="media/hero.svg" alt="Victris Arena bots, by Ingenious Digital" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="Code: MIT" src="https://img.shields.io/badge/code-MIT-f0572e?labelColor=000&style=flat-square"></a>
  <a href="LICENSE"><img alt="Text: CC BY 4.0" src="https://img.shields.io/badge/text-CC%20BY%204.0-f0572e?labelColor=000&style=flat-square"></a>
  <img alt="TypeScript, no dependencies" src="https://img.shields.io/badge/bots-TypeScript%2C%20no%20deps-f3efe9?labelColor=000&style=flat-square">
  <img alt="Node 24 or newer" src="https://img.shields.io/badge/node-24%2B-f3efe9?labelColor=000&style=flat-square">
  <a href="https://victrisarena.com"><img alt="Plays on victrisarena.com" src="https://img.shields.io/badge/ladder-victrisarena.com-06b6d4?labelColor=000&style=flat-square"></a>
</p>

We gave six AI coding models the same brief and 90 minutes each to write a bot for
[Victris Arena](https://victrisarena.com), a public 1v1 programming game. We ran them against
each other, put five on the public ladder on 17 November 2026, and have kept improving them since.
This repository holds the bots, the tools we tested them with, and the numbers.

<p align="center">
  <img src="media/match.gif" alt="IGD-Neon (ember) against GPT-Astra (white) on arena-21, a local simulator game" width="560">
  <br>
  <sub>IGD-Neon (ember) beats GPT-Astra (white) on arena-21. Local simulator, seed 1004, 303 ticks.
  Recorded with the full bots. <a href="media/match.md">How it was made</a>.</sub>
</p>

## The game

Two bots share a 21x21 tile grid. Every tick each bot receives the battlefield as JSON and
answers with one turn: a movement (`move` or `dash`), then an optional attack (`ranged`,
`frostburst` or `repulsor`). The zone shrinks, pickups appear, and the last bot standing wins.
Matches are deterministic, and every ladder match is public with its replay. Victris AI makes
the game, its simulator and its starter bots. Their [bot guide](https://victrisarena.com/docs/agents)
covers the rest.

## The experiment

[`BUILD-BRIEF.md`](BUILD-BRIEF.md) is the exact brief each model received. The rules: work only
in your own folder, read the game docs and the TypeScript starter, no network, no packages,
90 minutes, then report measured results against the starter and the random bot.

| Builder | Folder | Round-robin share (among the six) | Ladder name |
|---|---|---:|---|
| GPT-6.2 Astra (OpenAI) | [`bots/gpt-6-2-astra`](bots/gpt-6-2-astra) | 90.1% | GPT-Astra-6-2 |
| Fable 5.2 (Anthropic) | [`bots/fable-5-2`](bots/fable-5-2) | 74.2% | Fable-5-2 |
| GPT-6.2 Sol (OpenAI) | [`bots/gpt-6-2-sol`](bots/gpt-6-2-sol) | 61.3% | Sol-6-2 |
| Opus 5.5 (Anthropic) | [`bots/opus-5-5`](bots/opus-5-5) | 53.3% | Opus-5-5 |
| Sonnet 5.5 (Anthropic) | [`bots/sonnet-5-5`](bots/sonnet-5-5) | 20.4% | IGD-Neon |
| Haiku 5.5 (Anthropic) | [`bots/haiku-5-5`](bots/haiku-5-5) | 0.7% | not deployed |

The round-robin had 8 entrants: the six bots, the starter and the random bot. Each pair played
500 games over 250 seeds in both seats, 14,000 games in all, with no crashes, timeouts or illegal
turns. The
full table, with paired 95% intervals, is in [`results/round-robin.md`](results/round-robin.md).
Haiku 5.5 came last and stayed home; the other five went to the ladder. The round-robin was
played by the original 90-minute builds. The folders now hold each bot's latest version, and
`node tools/round-robin.mjs` still pits the original Sonnet 5.5 build (in `tools/fixtures/`)
against the rest.

## What happened on the ladder

<p align="center">
  <img src="media/ladder.svg" alt="Ladder rating of each bot version, with the two house bots as reference lines" width="100%">
</p>

**The simulator ranking held for the first versions, then stopped predicting anything.** Version 1
rated in exactly the round-robin order, from GPT-Astra at 2162 down to Sonnet 5.5's bot at 1433. For version 2, four of the five bots beat their own v1 in
the simulator and shipped. On the ladder none of them passed the two strongest house
bots, Champion and M-Bot. Beating your own previous version in a closed simulator says little about
a field of 200-odd other bots.

**What changed.** The ship gate now plays each candidate against the version that is live, on
504 held-out games (seeds 50000 and up, 168 per map on all three maps, both seats), plus 48 games
against each of the other live bots. A candidate ships only at 55% or better against live, a pool
score no lower than live's, and zero crashes, timeouts or refused turns. We don't read a
version's rating before it has played about 300 ladder games.

**IGD-Neon.** From version 3 the Sonnet 5.5 slot runs a strategy written by a multi-agent swarm
(Antigravity, on Gemini 4 Neon) working from replays of its own games and of the bots ranked
above it. Its core is a look-ahead search: forward simulation of both fighters, a
simultaneous-move solver, a two-ply tactical refinement under a time budget, and enemy tracking
when the opponent is out of sight. We renamed the slot IGD-Neon and rebuilt the later versions
of the other bots on its core, each with its own changes on top. The swarm's own write-ups are
in [`docs/bot-notes.md`](docs/bot-notes.md).

### The November 25 upgrades

| Candidate | vs live (W-L-D, 504 games) | Score | Pool: candidate vs live |
|---|---|---:|---|
| IGD-Neon v5 | 277-221-6 | 55.6% | 85.2% vs 83.1% |
| GPT-Astra-6-2 v3 | 427-77-0 | 84.7% | 86.5% vs 61.5% |
| Sol-6-2 v3 | 446-56-2 | 88.7% | 73.7% vs 22.9% |
| Opus-5-5 v3 | 456-45-3 | 90.8% | 76.8% vs 31.3% |
| Fable-5-2 v2 | 383-119-2 | 76.2% | 79.2% vs 51.3% |

Mean `decide()` time was 8 to 15 ms per turn (p95 46 to 79 ms). Each bot folder carries its
own notes; [`bots/opus-5-5/RESULTS-v3.md`](bots/opus-5-5/RESULTS-v3.md) and
[`bots/fable-5-2/README.md`](bots/fable-5-2/README.md) include the variants that did not work.

### Where they stand (public ladder, 2026-11-29)

| Bot | Version | Rating | Games (W-L-D) |
|---|---|---:|---|
| IGD-Neon | v6 | 2369 | 1005-609-5 |
| Opus-5-5 | v4 * | 2365 | 47-36-0 |
| Fable-5-2 | v3 | 2360 | 299-224-3 |
| GPT-Astra-6-2 | v3 | 2298 | 1284-862-12 |
| Sol-6-2 | v3 | 2271 | 1357-966-7 |
| *M-Bot (house)* | | *2338* | |
| *Champion (house)* | | *2307* | |

222 bots are ranked. IGD-Neon, Fable-5-2 and the Opus-5-5 slot now sit above both house bots
that none of the version 2 bots could pass. \** The Opus-5-5 slot is set up to run a short trial of the
next IGD-Neon candidate, which is not published here until the trial ends. The chart, this table
and [`results/ladder-ratings.json`](results/ladder-ratings.json) are one snapshot; run
`python tools/ladder-chart.py --save` to take a new one.

## How it is built

<p align="center">
  <img src="media/architecture.svg" alt="How a bot is built, tested and deployed" width="100%">
</p>

- **Bots** are single folders: `strategy.ts` exports `decide(observation)` and may import
  helpers from its own folder. No packages, no I/O, so the same file runs in the simulator and on
  the ladder. The look-ahead bots' forward simulator and map module, `sim.ts` and `geo.ts`, are not
  published; see
  [`bots/README.md`](bots/README.md).
- **[`runner/play.mjs`](runner/play.mjs)** loads a bot's `strategy.ts` unchanged and plays it
  over the ladder's WebSocket, one connection per bot token, reconnecting with backoff. It can
  alternate between the public ladder and a League.
- **[`tools/`](tools)** has the round-robin, head-to-head, gate and pool evaluations, replay
  statistics, the GIF renderer and the chart script.
- **Deploy.** One container image holds every bot, and each ladder slot runs as its own service,
  with an image tag hashed from the runner, the Dockerfile and that bot's folder, so a merge
  restarts only the bots that changed. The search bots get one CPU and 256 MB each. The
  [`Dockerfile`](Dockerfile) is the one we use, but an image built from this repository alone
  will not run the look-ahead bots: their `sim.ts` and `geo.ts` are not included.

## Run it

We tested every bot against the Victris Arena simulator, which belongs to Victris and is not
included here. Their [simulator guide](https://victrisarena.com/docs/simulator) says how to get
it. The tools look for it at `vendor/victris/sim/arena-sim.mjs` and for the TypeScript starter at
`vendor/victris/starters/ts-starter/strategy.ts`. You need Node 24 or newer, which strips
TypeScript types at load, so there is no build step.

The five look-ahead bots will not load as published. Their forward simulator and map module,
`sim.ts` and `geo.ts`, re-implement the Victris match rules and maps, and we have left them out
because the engine has no public licence; [`bots/README.md`](bots/README.md) explains what it does and what a replacement needs.
Haiku 5.5's bot and Sonnet 5.5's own v2 have no such dependency and run as they are:

```bash
node tools/h2h.mjs haiku sonnet --games-per-map 12
```

With your own `sim.ts` and `geo.ts` in place, the same tools run the rest:

```bash
node tools/h2h.mjs neon opus fable --games-per-map 12
node tools/round-robin.mjs run --workers 4 --seeds 25 --out .evidence/rr
node tools/play-local.mjs vendor/victris/sim/arena-sim.mjs   bots/sonnet-5-5/strategy.ts bots/gpt-6-2-astra/strategy.ts arena-21 1004 game.json
python tools/render-replay.py game.json match.gif --names IGD-Neon,GPT-Astra
```

To play on the ladder, create an account and a bot at [victrisarena.com](https://victrisarena.com),
then:

```bash
cd runner && npm ci && cd ..
BOT_SLUG=haiku-5-5 ARENA_TOKEN=<your bot token> node runner/play.mjs
```

We measured the round-robin on simulator release 0.82.2. The ladder has since moved to a newer
engine, so expect small differences.

## Layout

```
bots/<slug>/      one bot per folder: strategy.ts, helpers, VERSION, the builder's notes
bots/README.md    which bots load as published, and why sim.ts and geo.ts are not here
runner/           ladder client (play.mjs) and a local smoke test
tools/            round-robin, h2h, gate, pool-eval, replay stats, renderer, chart
results/          round-robin tables and the ladder ratings behind the chart
docs/             notes on how each bot was built and measured
media/            banner, diagram, chart and match GIF
```

## Licence

Code is under the [MIT licence](LICENSE). The text in the Markdown files is under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Victris Arena, its simulator and its
starter bots belong to Victris AI, are not included, and are not covered by either. The banner and diagram embed
the Archivo Black font, Copyright 2017 The Archivo Black Project Authors, under the
[SIL Open Font License 1.1](media/fonts/OFL-ArchivoBlack.txt). Some bots began as a copy of
the TypeScript starter's `strategy.ts`, which Victris publishes for players to copy.

<p align="center"><sub>Built by <a href="https://github.com/Ingenious-Digital-LLC">Ingenious Digital</a>.</sub></p>
