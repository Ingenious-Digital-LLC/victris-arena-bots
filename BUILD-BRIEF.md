# Build one Victris Arena bot

You are one of six builders. Each builder runs on a different model and builds its own bot from
the same materials. Afterwards the six bots and the starters play a round-robin in the local
simulator, the weakest bot is dropped, and the other five go to the public ladder. Your launch
message names your model label and your folder.

## What Victris Arena is

A 1v1 game on a 21x21 tile grid, played in ticks. Each tick the bot gets an observation and
answers with one turn: a movement (`move` or `dash`), then an optional attack (`ranged`,
`frostburst` or `repulsor`). The docs explain the timing model, which decides whether dodges work.

## Materials (all local, read-only, already downloaded)

`vendor/victris/`

| Path | What |
|---|---|
| `docs/bot-guide.md` | message flow and the timing model. Read it first. |
| `docs/ranged-attacks.md` | how the three attacks work |
| `docs/simulator.md` | how to run games locally, including with your own bot |
| `docs/` (others) | API and ladder reference, if present |
| `starters/ts-starter/` | the TypeScript starter: `strategy.ts` and `bot.ts` |
| `starters/lib/`, `starters/random/`, `starters/py-starter/` | the client library, the random bot, the Python starter |
| `sim/arena-sim.mjs` | the simulator, an ES module with no dependencies (Node 24 is installed) |

You have no network and need none.

## The job

1. Read the three docs, then the TypeScript starter.
2. Write your bot in `strategy.ts` in your folder. It starts as a copy of the starter's
   `strategy.ts`. Keep the starter's exported names and signatures exactly, so the starter's
   `bot.ts` and the tournament harness can load your file in place of the starter's. Helper files
   are fine if they sit in your folder and are imported with relative paths. TypeScript only, no
   packages, no network calls, no file or clock tricks at play time.
3. Test in the simulator against the starter strategy and the random bot, and against earlier
   versions of your own bot. Improve it. This is the real work: use the time.
4. Measure. Play at least 200 games against the TypeScript starter and 200 against the random
   bot, with fixed seeds you write down, your bot in each seat half the time.
5. Write `DONE.md` in your folder (see below), then stop.

## Rules

- Work only inside your folder. Do not read, list or copy any other folder under `bots/`. The
  comparison between models is the point, so another builder's work would spoil it.
- Do not run `git`. The orchestrator commits your folder.
- Do not register a bot, contact the live ladder, or handle any token.
- The machine has 4 CPUs shared by six builders. Run one simulator process at a time, on one
  worker, and keep any single batch under two minutes.
- Budget: 90 minutes from your start. `.started` in your folder holds your start time; check the
  clock with `date -u`. At 90 minutes, finish with the best version you have.
- Do not ask questions. If something is unclear, decide, and note the choice in `DONE.md`.

## DONE.md

```
# <model label>
status: DONE
started: <from .started>   finished: <date -u>
## Approach
<5 to 10 lines: what the bot does and why>
## Measured
| opponent | games | wins | losses | draws | seeds |
| ts-starter | ... |
| random | ... |
command used: <the exact command>
## Choices and doubts
<anything you decided without being told, anything you are unsure of>
```

A `DONE.md` whose numbers you did not measure is worse than none. If the bot fails to load or you
ran out of time, write `status: PARTIAL` and say what works.
