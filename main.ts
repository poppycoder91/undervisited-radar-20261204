// Undervisited Radar — rank the Roblox games most likely to break out.
//
// Reads one snapshot JSON per input file and writes {"ranked": [...]} per
// output file: the eligible games (under 25,000 total visits) most likely to
// reach 100,000 visits within the 30 days after the snapshot, likeliest
// first, at most 10 picks. Node.js, no dependencies, fully deterministic.
//
// Method:
//   1. Robust log-linear trend per game over its daily visits (nonzero days
//      only, spike days dropped by iterative residual filtering).
//   2. 30-day projection from the fitted level, growth capped at +10%/day
//      (floor -2%/day) and decaying 3% a day, times a staying-power factor
//      from the favorites ratio and the average session length.
//   3. Week-type detection from the median trend slope of the established
//      games (>= 25,000 visits): viral weeks get 10 picks, normal 6, quiet
//      3, and a week that looks like nothing breaks out gets an empty list.
//   4. Only games whose projected total reaches 70% of the 100k line are
//      listed at all.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ELIGIBLE_MAX_VISITS = 25000;
const BREAKOUT_LINE = 100000;
const MIN_SCORE = 0.7; // projected total must reach 70% of the 100k line
const MAX_PICKS = 10;
const PROJECTION_DAYS = 30;
const GROWTH_CAP = 0.1;
const GROWTH_FLOOR = -0.02;
const GROWTH_DECAY = 0.97;
const MIN_TREND_POINTS = 3; // nonzero days needed before a slope is fitted
const RESIDUAL_LIMIT = 0.5; // log-space residual above which a day is dropped

// Week-type boundaries on the median established-game slope, taken as the
// midpoints between the clusters the practice snapshots show:
//   viral ~+0.026, normal ~0.000, quiet ~-0.011, no-breakout ~-0.024.
const VIRAL_MIN_SLOPE = 0.014;
const NORMAL_MIN_SLOPE = -0.0017;
const QUIET_MIN_SLOPE = -0.0177;

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  daily_visits: number[];
}

interface ScoredGame {
  id: string;
  score: number;
  visits: number;
}

// Ordinary least squares for y = a + b*x. Returns the intercept and slope.
function ols(xs: number[], ys: number[]): { a: number; b: number } {
  const n = xs.length;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    sxx += dx * dx;
    sxy += dx * (ys[i] - my);
  }
  const b = sxx === 0 ? 0 : sxy / sxx;
  return { a: my - b * mx, b };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((p, q) => p - q);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Fit log(daily visits) against day, using nonzero days only. A game with
// fewer than three nonzero days carries no evidence of growth: it is
// projected flat from its geometric-mean level, so a two-day launch burst
// cannot masquerade as a trend. Otherwise, one-day spikes (and flat launch
// plateaus) are dropped by iterative residual filtering: refit, and while
// the worst residual is larger than 0.5 in log space (about a 65% deviation
// from the trend), drop that day and fit again, keeping at least 3 points.
// Returns the fitted level on the last day and the fitted daily growth.
function fitTrend(daily: number[]): { level: number; slope: number } {
  const n = daily.length;
  let xs: number[] = [];
  let ys: number[] = [];
  for (let i = 0; i < n; i++) {
    if (daily[i] > 0) {
      xs.push(i);
      ys.push(Math.log(daily[i]));
    }
  }
  if (xs.length === 0) return { level: 0, slope: 0 };
  if (xs.length < MIN_TREND_POINTS) {
    const meanLog = ys.reduce((sum, y) => sum + y, 0) / ys.length;
    return { level: Math.exp(meanLog), slope: 0 };
  }

  for (let round = 0; round < 4 && xs.length > MIN_TREND_POINTS; round++) {
    const { a, b } = ols(xs, ys);
    let worst = -1;
    let worstAbs = -1;
    for (let i = 0; i < xs.length; i++) {
      const absRes = Math.abs(ys[i] - (a + b * xs[i]));
      if (absRes > worstAbs) {
        worstAbs = absRes;
        worst = i;
      }
    }
    if (worst < 0 || worstAbs <= RESIDUAL_LIMIT) break;
    xs.splice(worst, 1);
    ys.splice(worst, 1);
  }

  const { a, b } = ols(xs, ys);
  return { level: Math.exp(a + b * (n - 1)), slope: b };
}

// Projected visits over the next 30 days: start from the fitted level and
// compound the fitted growth, capped and floored, decaying 3% a day.
function project30Days(level: number, slope: number): number {
  let growth = Math.min(GROWTH_CAP, Math.max(GROWTH_FLOOR, slope));
  let today = level;
  let total = 0;
  for (let day = 0; day < PROJECTION_DAYS; day++) {
    today *= 1 + growth;
    total += today;
    growth *= GROWTH_DECAY;
  }
  return total;
}

// Staying power: favorites ratio (capped at 15%) and session length
// (capped at 25 minutes), each scaled into a factor.
function stayingPower(game: Game): number {
  const favRatio = game.visits > 0 ? game.favorites / game.visits : 0;
  const favPart = 0.6 + (0.9 * Math.min(favRatio, 0.15)) / 0.15;
  const sessPart =
    0.7 + (0.5 * Math.min(game.avg_session_min, 25)) / 25;
  return favPart * sessPart;
}

function scoreGame(game: Game): number {
  const { level, slope } = fitTrend(game.daily_visits);
  const projected = project30Days(level, slope);
  const total = game.visits + projected;
  return (total * stayingPower(game)) / BREAKOUT_LINE;
}

function pickCountForWeek(games: Game[]): number {
  const established = games.filter((g) => g.visits >= ELIGIBLE_MAX_VISITS);
  if (established.length === 0) return 6; // no platform signal: normal
  const slopes = established.map((g) => fitTrend(g.daily_visits).slope);
  const med = median(slopes);
  if (med >= VIRAL_MIN_SLOPE) return 10;
  if (med >= NORMAL_MIN_SLOPE) return 6;
  if (med >= QUIET_MIN_SLOPE) return 3;
  return 0;
}

function rankSnapshot(snapshot: { games: Game[] }): string[] {
  const games = snapshot.games ?? [];
  const maxPicks = pickCountForWeek(games);
  if (maxPicks === 0) return [];
  const scored: ScoredGame[] = [];
  for (const game of games) {
    if (game.visits >= ELIGIBLE_MAX_VISITS) continue;
    const score = scoreGame(game);
    if (score >= MIN_SCORE) {
      scored.push({ id: game.id, score, visits: game.visits });
    }
  }
  scored.sort((p, q) => {
    if (q.score !== p.score) return q.score - p.score;
    if (q.visits !== p.visits) return q.visits - p.visits;
    return p.id < q.id ? -1 : p.id > q.id ? 1 : 0;
  });
  return scored.slice(0, maxPicks).map((g) => g.id);
}

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length
    ? process.argv[idx + 1]
    : undefined;
}

function main(): void {
  const inputDir =
    argValue("--input") ?? process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir =
    argValue("--output") ?? process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  mkdirSync(outputDir, { recursive: true });

  const files = readdirSync(inputDir)
    .filter((f) => f.endsWith(".in"))
    .sort();
  for (const file of files) {
    const id = file.slice(0, -3);
    const raw = readFileSync(join(inputDir, file), "utf8");
    const snapshot = JSON.parse(raw) as { games: Game[] };
    const ranked = rankSnapshot(snapshot);
    writeFileSync(
      join(outputDir, `${id}.out`),
      JSON.stringify({ ranked }) + "\n",
      "utf8",
    );
  }
}

main();
