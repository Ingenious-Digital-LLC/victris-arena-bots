# v4

> Kept as written during the build. The code it describes is in `bots/sonnet-5-5`. Paths under `.evidence/`, `bots/swarm/` and `tools/replay-from.mjs` refer to the working repository and are not included here.

status: PARTIAL in the finish pass; promoted after the orchestrator's held-out check (last section)

Started (UTC): 2026-11-19 17:24:29 (finish pass; initial swarm started at 16:25:55).
Finished (UTC): 2026-11-19 18:18:46.

Retained `bots/sonnet-5-5/` from `12a3914`. Change 1 missed the head-to-head gate. Wider search cleared head-to-head but missed the Astra v2 pool limit by 0.33 percentage points. Neither variant cleared the full gate; do not promote on these results.

## What changed from v3

- `12a3914` (Change 1; findings 1/2/4): trace exact projectile hazards, preserve legal frostburst and ranged turns through simultaneous movement, infer opponent cooldowns in fog, and tighten lead eligibility using consecutive visibility and fresh direction. Frozen v3 already required a modeled idle enemy with zero move cooldown.

## Development experiments

| Development candidate | H2H vs v3 | Extended pool | Recorded-move restarts |
|---|---:|---:|---:|
| Change 1 (kept) | 106–110–0 (49.1%) | 288–36–0 (88.9%) | 37–13–0 |
| Findings 1/3: remove deferred ranged credit against locked targets | 112–103–1 (51.9%) | 269–51–4 (83.0%) | 45–5–0 |
| Finding 2: price ranged follow-up after a slowed step out of frost | 105–110–1 (48.6%) | 279–44–1 (86.1%) | 38–12–0 |
| Finding 1: pair direct ranged and frostburst at equal search depth | 107–107–2 (49.5%) | 277–46–1 (85.5%) | 39–11–0 |
| Finding 8: arena-only ranged exposure after an ordinary step | 115–101–0 (53.2%) | 279–44–1 (86.1%) | 38–12–0 |
| Wider deterministic two-ply refinement (4×4 to 6×6) | 130–85–1 (60.2%) | 278–46–0 (85.8%) | 49–1–0 |

The ranged experiment lost 16.7 points against each Fable relative to Change 1; the frost experiment lost 11.1 points against Fable v1 and did not improve head-to-head. Both ran independently against Change 1, with zero refusals, crashes, timeouts or harness errors. The original two-rejection stop triggered validation; the orchestrator then extended development to four consecutive rejections or 19:20Z. The saved wholesale combat rewrites mixed several decisions; the saved multi-ply patch chose depth using a wall clock. None of those patches was applied.

The explicit attack-slot comparison retained legal direct-shot and frostburst pairs for the same movement and refined both against the same replies, with no evaluation-weight changes. Dropped: +1 head-to-head win of 216 and +2 restart wins did not offset −11 pool wins, including −13.9 pp vs Fable and −11.1 pp vs Sonnet v2. All runs were clean.

The arena-only exposure term raised `arena-21` from 33/72 to 42/72 (45.8% to 58.3%) and preserved all 360 non-arena H2H and pool final hashes. Dropped: it lost nine pool wins, including five of 12 arena wins against Fable v2 (−13.9 pp over all three maps). All runs were clean. This was the fourth consecutive rejection. No new tuning followed; the already prepared width comparison and Sol ablations ran to completion.

Wider search refined up to 36 pairs instead of 16, with a fixed cap and no timer-dependent decisions. It cleared all development head-to-head thresholds (arena 61.1%, columns 62.5%, pillars 56.9%). The small development pool lost 19.4 pp vs Fable and 11.1 pp vs Sol v2 relative to Change 1; neither matchup failed the fresh v3-relative validation margin. Astra v2 did. Development head-to-head decide mean / p95 / max: **0.80 / 2.96 / 21.80 ms**; pool **1.03 / 3.70 / 19.73 ms**. All runs were clean. Timing across separate runs is not a controlled latency comparison.

## Checks

```sh
node --test a legality test (not included) a legality test (not included)

# Development: c1 uses v4; shot, frost, slot, arena, and wide use .evidence/finish-$name/strategy.ts.
node tools/gate.mjs --bot "$bot" --opponent v3 --games-per-map 72 --seed-start 1000 --workers 4 --quiet --json .evidence/finish-"$name"-h2h.json
node tools/pool-eval.mjs --bot "$bot" --extended --games-per-map 12 --seed-start 1000 --workers 4 --quiet --json .evidence/finish-"$name"-pool.json
node .evidence/run-restarts.mjs --positions .evidence/v3-replay-positions.json --bot "$bot" --workers 4 --json .evidence/finish-"$name"-restarts.json --quiet

# Validation: seeds 50000–50059, both seats, 120 games/map (360 per matchup).
node tools/gate.mjs --bot v4 --opponent v3 --games-per-map 120 --seed-start 50000 --workers 4 --quiet --json .evidence/finish-val-h2h.json
for bot in v3 v4; do
  node tools/pool-eval.mjs --bot "$bot" --extended --games-per-map 120 --seed-start 50000 --workers 4 --quiet --json ".evidence/finish-val-$bot-pool.json"
  node .evidence/run-restarts.mjs --positions .evidence/v3-replay-positions.json --bot "$bot" --workers 4 --json ".evidence/finish-val-$bot-restarts.json" --quiet
done

# Wider-search validation: seeds 52000–52059, same schedule and workers as Change 1.
bash .evidence/finish-next-val.sh valwide 52000 .evidence/finish-wide/strategy.ts

# Sol v2 ablation: seeds 2000–2059, both seats, 120 games/map per variant.
for name in v3 v4 sol-lead sol-track sol-hazard sol-sanitize; do
  bot=$name
  case "$name" in sol-*) bot=.evidence/finish-"$name"/strategy.ts;; esac
  node tools/gate.mjs --bot "$bot" --opponent sol-v2 --games-per-map 120 --seed-start 2000 --workers 4 --quiet --json .evidence/finish-ablate-"$name".json
done
```

Development head-to-head used seeds 1000–1035, pool seeds 1000–1005, both seats. The restart driver calls `tools/replay-from.mjs` in an isolated process for each position, with warmup and recorded opponent inputs. Manifest SHA-256: `aaaaf8b74ea45f1a4e7e834e167bd14a1c329a4cb5f5b8a3c970cba678d382ac`. The fixture and raw JSON are under ignored `.evidence/`.

## Change 1 validation results

### Head-to-head against v3

| Map | W–L–D | Win % | Distinct final states |
|---|---:|---:|---:|
| arena-21 | 52–68–0 | 43.3% | 120/120 |
| columns-21 | 69–50–1 | 57.5% | 120/120 |
| pillars-21 | 68–49–3 | 56.7% | 120/120 |
| **Total** | **189–167–4** | **52.5%** | **360/360** |

Both sides had zero refusals, crashes and timeouts; no harness errors. Decide mean / p95 / max: v4 **0.89 / 3.19 / 89.55 ms**, v3 **1.08 / 3.80 / 56.69 ms**. Draws count as non-wins; neither the 55% overall floor nor arena's 50% floor was met.

### Extended pool

| Opponent | v3 W–L–D | Change 1 W–L–D | Δ win pp |
|---|---:|---:|---:|
| Sonnet v2 | 354–6–0 | 350–10–0 | −1.11 |
| Opus | 327–32–1 | 335–23–2 | +2.22 |
| Sol | 302–58–0 | 312–48–0 | +2.78 |
| Fable | 248–108–4 | 268–90–2 | +5.56 |
| Astra | 256–102–2 | 271–88–1 | +4.17 |
| Astra v2 | 251–107–2 | 262–95–3 | +3.06 |
| Sol v2 | 301–58–1 | 314–44–2 | +3.61 |
| Fable v2 | 221–137–2 | 244–112–4 | +6.39 |
| TS starter | 352–8–0 | 357–2–1 | +1.39 |
| **Total** | **2,612–616–12 (80.6%)** | **2,713–512–15 (83.7%)** | **+3.12** |

All nine opponents passed the ≤3 pp regression bar on this seed block. Both versions had zero refusals, crashes, timeouts, harness errors and diversity warnings. Pool decide mean / p95 / max: Change 1 **0.96 / 3.29 / 23.86 ms**; v3 **1.15 / 3.82 / 51.58 ms**.

### Replay restarts

| Map | Positions | v3 W–L–D | Change 1 W–L–D |
|---|---:|---:|---:|
| arena-21 | 20 | 0–20–0 | 18–2–0 |
| columns-21 | 15 | 0–15–0 | 9–6–0 |
| pillars-21 | 15 | 0–15–0 | 10–5–0 |
| **Total** | **50** | **0–50–0** | **37–13–0** |

All 100 starts were clean. The opponent does not react; see limitations below.

## Wider-search validation results

| Map | W–L–D vs v3 | Win % | Distinct final states |
|---|---:|---:|---:|
| arena-21 | 76–43–1 | 63.3% | 120/120 |
| columns-21 | 76–42–2 | 63.3% | 120/120 |
| pillars-21 | 77–42–1 | 64.2% | 120/120 |
| **Total** | **229–127–4** | **63.6%** | **360/360** |

The wider candidate passed both head-to-head floors on seeds 52000–52059 with no refusals, crashes, timeouts or harness errors. Decide mean / p95 / max: wider candidate **0.77 / 2.82 / 17.77 ms**, v3 **0.85 / 2.95 / 18.10 ms**.

### Extended pool

| Opponent | v3 W–L–D | Wider search W–L–D | Δ win pp |
|---|---:|---:|---:|
| Sonnet v2 | 356–4–0 | 358–2–0 | +0.56 |
| Opus | 332–26–2 | 338–22–0 | +1.67 |
| Sol | 313–46–1 | 338–22–0 | +6.94 |
| Fable | 256–103–1 | 279–75–6 | +6.39 |
| Astra | 256–103–1 | 284–76–0 | +7.78 |
| **Astra v2** | **269–88–3** | **257–102–1** | **−3.33 (fail)** |
| Sol v2 | 307–53–0 | 304–56–0 | −0.83 |
| Fable v2 | 231–120–9 | 240–118–2 | +2.50 |
| TS starter | 354–6–0 | 357–3–0 | +0.83 |
| **Total** | **2,674–549–17 (82.5%)** | **2,755–476–9 (85.0%)** | **+2.50** |

The wider candidate needed two more Astra v2 wins to stay within 3 pp. Both versions had zero refusals, crashes, timeouts, harness errors and diversity warnings. Pool decide mean / p95 / max: wider candidate **0.99 / 3.50 / 34.06 ms**; v3 **1.09 / 3.62 / 24.54 ms**.

### Replay restarts

| Map | Positions | v3 W–L–D | Wider search W–L–D |
|---|---:|---:|---:|
| arena-21 | 20 | 0–20–0 | 20–0–0 |
| columns-21 | 15 | 0–15–0 | 14–1–0 |
| pillars-21 | 15 | 0–15–0 | 15–0–0 |
| **Total** | **50** | **0–50–0** | **49–1–0** |

All 100 starts were clean. The 49 restart wins do not override the failed pool gate.

## Known weaknesses

In the restart benchmark, the opponent replays recorded commands and never reacts to v4. Restart wins are weak evidence: they show recovery from the sampled positions against those inputs, not an improvement against an adaptive opponent or on the ladder. No ladder access, promotion or push was performed.

### Sol v2 regression (orchestrator follow-up)

The orchestrator independently reported 81.7% for v4 vs 90.0% for v3 on its own seeds, a −8.3 pp regression. The small development sample did not reproduce the aggregate drop: v4 won 31/36 vs v3's 30/36, but pillars fell from 11/12 to 10/12. In the two paired pillars games that flipped from a v3 win to a v4 non-win, Sol's healing rose from 23.7 to 41.0 HP per 100 ticks and its ranged damage from 26.8 to 51.8 per 100 ticks. These are outcome correlations in two games, not an isolated cause.

On validation seeds 50000–50059, Change 1 instead won 314/360 vs v3's 301/360 (+3.61 pp). The drop on the orchestrator block is real but not consistent across seed blocks. The leave-one-component-out comparison uses a third, development-only block; it does not tune on the orchestrator seeds.

| Sol v2 matchup, seeds 2000–2059 | Arena wins | Columns wins | Pillars wins | Overall W–L–D | Δ vs Change 1, pp (95% interval) |
|---|---:|---:|---:|---:|---:|
| Frozen v3 | 85/120 | 96/120 | 111/120 | 292–67–1 (81.1%) | −3.89 [−9.05, +1.27] |
| Change 1 | 88/120 | 104/120 | 114/120 | 306–51–3 (85.0%) | — |
| Restore v3 lead history/eligibility | 98/120 | 105/120 | 117/120 | 320–39–1 (88.9%) | +3.89 [−0.18, +7.96] |
| Remove new cooldown/position inference and zone counting | 90/120 | 96/120 | 110/120 | 296–62–2 (82.2%) | −2.78 [−6.15, +0.60] |
| Restore sampled projectile hazards | 85/120 | 106/120 | 115/120 | 306–52–2 (85.0%) | 0.00 [−5.01, +5.01] |
| Reintroduce conservative sanitizer origins | 89/120 | 102/120 | 114/120 | 305–54–1 (84.7%) | −0.28 [−4.72, +4.17] |

Each variant removed one Change 1 component without changing the rest; the sanitizer variant retained the exact-origin legality guard and added old conservative origins, so it tests over-stripping and not the entire old search. Intervals are approximate paired estimates clustered by seed (both seats and all maps), unadjusted for multiple comparisons. All 2,160 games were clean.

The lead-policy change is the leading suspect: restoring the older lead behavior gained 14 wins, 10 on arena, without removing the idle/zero-move-cooldown requirement. The interval includes zero and Change 1 itself improved on this block, so the ablation does not establish the cause of the orchestrator-specific loss. The direct discriminator is for the orchestrator to run its held-out matched schedule against the lead-only variant at `.evidence/finish-sol-lead/strategy.ts`; no lead-policy rollback is justified here.

## Cockpit held-out check and promotion (2026-11-19 18:36Z)

The finish pass above stopped at PARTIAL on validation seeds. The orchestrator then ran both candidates
on seeds nobody had used (80000..80083 head to head, 81000..81039 for the extended pool), both
seats, 8 workers. Raw output: `.evidence/gate-final/out.txt` and `out-c1pool.txt` (not committed).

| Held-out seeds | v3 | v4 = Change 1 (`12a3914`) | Change 1 + wider search |
|---|---:|---:|---:|
| Head to head vs v3, 504 games | | 294–205–5 (58.3%) | 297–205–2 (58.9%) |
| arena-21 / columns-21 / pillars-21 vs v3 | | 58.3% / 61.3% / 55.4% | 53.6% / 65.5% / 57.7% |
| Extended pool, 2,160 games | 1799–354–7 (83.3%) | 1823–336–1 (84.4%) | 1785–363–12 (82.6%) |
| Largest drop against one opponent vs v3 | | −1.6 points (gpt-6-2-sol, fable-v2) | −8.3 points (fable-v2) |
| Refused / crashes / timeouts | 0 | 0 | 0 |

Change 1 alone clears the bar from `BRIEF-swarm-2.md` on these seeds: at least 55% against v3
overall, at least 50% on every map, no pool opponent more than 3 points under v3, clean hygiene.
The wider search does not: it is level with Change 1 against v3, worse on arena-21 and 8.3 points
worse against fable-v2. Its 63.6% on validation seeds 52000..52059 did not repeat.

Decision: `bots/sonnet-5-5/` (Change 1) is promoted to `bots/sonnet-5-5/` as `v4`. The wider search
is dropped.

Expectation: the pool gain over v3 is about one point, so the ladder rating should land near v3's
(about 2270 at 600 games). The ladder is read at about 300 games; the slot goes back to v3 if v4
sits more than 30 points under that.

The 50-position restart numbers above (37–13 against v3's 0–50) replay the opponent's recorded
commands, so the opponent does not react to the new bot. They are weak evidence and played no
part in this decision.
