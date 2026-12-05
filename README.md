# Undervisited Radar — Rank the Next Roblox Breakout

Entry for the make.fun bounty `u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4`
($500, top 15 paid; deadline Mon 7 Dec 2026 03:00 WIB). Built by KAI for
@poppy-wahyu. **Not submitted yet** — build only; the parent agent owns init/submit.

## What the program does

`main.ts` (Node.js, no dependencies, deterministic) reads one snapshot from
`/input/<id>.in` and writes `{"ranked": [...]}` to `/output/<id>.out`: the
eligible games (under 25,000 total visits) most likely to pass 100,000 visits
within the 30 days after the snapshot, likeliest first, at most 10 picks.

## Method

The hidden snapshots are **simulated by make.fun, not recorded from Roblox**
(the kit's RULES.txt says so), and names/creators/ids carry no signal. So the
program is a forecaster fitted on the kit's 12 public practice snapshots, not
a ranking of real Roblox games:

1. **Robust log-linear trend per game.** Fit log(daily visits) against day
   over the 14 days, nonzero days only, dropping spike days by iterative
   residual filtering (a one-day spike that fades, or a flat launch plateau,
   must not masquerade as growth). The fitted level at the last day and the
   fitted daily growth rate are the signal.
2. **30-day projection.** Project from the fitted level with the fitted
   growth rate capped at +10%/day (floor −2%/day), decaying 3% a day — growth
   in the simulation does not last forever. Multiply by a staying-power
   factor from the favorites ratio and the average session length, the two
   signals the brief says show staying power:
   `q = (0.6 + 0.9·min(fav, 0.15)/0.15) · (0.7 + 0.5·min(sess, 25)/25)`.
   Score = (visits + projected 30-day visits) · q / 100,000.
3. **Week-type detection from the platform itself.** The median trend slope
   of the established games (≥ 25,000 visits) separates the four week kinds
   the simulation draws: viral weeks drift ≈ +0.027 (11–18 breakouts),
   normal weeks ≈ 0 (4–8), quiet weeks ≈ −0.01 (2–4), no-breakout weeks
   ≈ −0.024 (none). The pick count follows the week type because the score's
   denominator grows with the list length: 10 picks viral, 6 normal, 3 quiet,
   and an empty list when the week looks like nothing breaks out (an empty
   list scores 1 there; any pick scores 0).
4. **Minimum bar.** Only picks whose projected total reaches 70% of the
   100k line are listed; if the top game is below that, the list is empty.

## Results on the public examples

Graded with the kit's own checker
(`node examples/reference/checker/pack/main.ts <input> <reference> <answer>`):

| case | breakouts | score | bar 0.4 | | case | breakouts | score | bar 0.4 |
|------|-----------|-------|---------|-|------|-----------|-------|---------|
| ex1  | 1         | 1.000 | pass    | | p07  | 15        | 0.402 | pass    |
| p01  | 2         | 0.469 | pass    | | p08  | 14        | 0.867 | pass    |
| p02  | 2         | 0.704 | pass    | | p09  | 16        | 0.466 | pass    |
| p03  | 3         | 0.765 | pass    | | p10  | 0         | 1.000 | pass    |
| p04  | 5         | 0.553 | pass    | | p11  | 0         | 1.000 | pass    |
| p05  | 4         | 0.410 | pass    | | p12  | 0         | 1.000 | pass    |
| p06  | 7         | 0.555 | pass    | |      |           |       |         |

**13/13 pass at the dev bar (0.4)** — dev score 100/100 (4 + 12×8). Total
score 8.19/12. At the hidden bars (0.2/0.4/0.6, five tests each) this would
pass roughly the 0.2 and 0.4 bars everywhere and the 0.6 bar on about half
the breakout weeks; the no-breakout weeks score 1.0.

Known limits (honest): games that are flat at the snapshot and only start
rising inside the 30 days after it carry no signal — the brief says so, and
the practice data confirms it (e.g. p07 g75162, g31266). Brand-new games
with 1–2 days of history were tested with a launch-growth bonus and it
**hurt** (fell to 11/12), so no such bonus is used.

## Reproduce

```sh
# grade all 13 public examples locally
K=~/workspace/makefun/undervisited-radar-kit/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4-kit/examples
mkdir -p /tmp/in /tmp/out && cp $K/input/*.in /tmp/in/
MAKEFUN_INPUT_DIR=/tmp/in MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
for f in ex1 p01 p02 p03 p04 p05 p06 p07 p08 p09 p10 p11 p12; do
  node $K/reference/checker/pack/main.ts $K/input/$f.in $K/reference/$f.out /tmp/out/$f.out
done
```

Two runs produce byte-identical outputs; 13 cases run in ~0.3s total, far
inside the 2s-per-case cap.

## Sources

- Kit + rules + practice snapshots:
  `~/workspace/makefun/undervisited-radar-kit/` (downloaded from
  https://make.fun/c/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4/kit)
- All numbers in the method above come from those 12 practice snapshots and
  their reference outcomes; no real Roblox data was used, because the hidden
  tests are simulated.
