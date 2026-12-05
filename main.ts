// Undervisited Radar — rank the next Roblox breakout (make.fun).
//
// Reads one snapshot from /input/<id>.in and writes {"ranked": [...]} to
// /output/<id>.out: the eligible games (under 25,000 total visits) most likely
// to pass 100,000 visits within the 30 days after the snapshot, likeliest first.
// Run as: node main.ts   (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR stand in for
// /input and /output outside the sandbox; --input/--output also work.)
//
// Method (fitted on the kit's 12 public practice snapshots; see README.md):
//   1. For each game, fit a robust log-linear trend to its daily visits
//      (nonzero days only, spike days dropped by iterative residual filtering).
//      The fitted level at the last day and the fitted daily growth rate are
//      what matter — a single spike day or a flat launch plateau must not
//      masquerade as growth.
//   2. Project the next 30 days from that trend (growth capped at +10%/day,
//      decaying 3% a day — growth in the simulation does not last forever),
//      and multiply by a staying-power factor from the favorites ratio and
//      the average session length, the two signals the brief says show
//      staying power.
//   3. Read the week's type off the platform itself: the median trend slope
//      of the established games (>= 25,000 visits) separates viral weeks
//      (drift ~+0.027, 11-18 breakouts) from normal (~0, 4-8), quiet
//      (~-0.01, 2-4) and no-breakout weeks (~-0.024, none). The pick count
//      follows the week type, because the score's denominator grows with the
//      list length: 10 picks in a viral week, 6 in a normal week, 3 in a
//      quiet week, and an empty list when the week looks like nothing breaks
//      out (an empty list scores 1 there, any pick scores 0).
//   4. Only picks whose projected total reaches 70% of the 100k line are
//      listed at all.
//
// Deterministic: fixed sort orders, no Date.now(), no randomness, no network.
// Two runs on the same input produce byte-identical outputs.

import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, basename } from "node:path";

interface Game {
  id: string;
  name: string;
  creator: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

interface Snapshot {
  snapshot_date: string;
  games: Game[];
}

// --- CLI / env ---------------------------------------------------------------

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1] as string;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const INPUT_DIR = arg("input", process.env.MAKEFUN_INPUT_DIR ?? "/input");
const OUTPUT_DIR = arg("output", process.env.MAKEFUN_OUTPUT_DIR ?? "/output");

// --- model constants (fitted on the 12 public practice snapshots) ------------
const SLOPE_CAP = 0.1; // fastest sustained daily growth we believe
const SLOPE_FLOOR = -0.02;
const DECAY = 0.97; // daily growth decays 3% a day over the 30-day window
const MIN_SCORE = 0.7; // projected total must reach 70% of the 100k line
const ELIGIBLE_MAX = 25000;
const BREAKOUT_LINE = 100000;

// --- robust log-linear trend -------------------------------------------------

interface Fit {
  slope: number;
  level: number; // fitted daily visits at the last day of the window
  npts: number;
}

function ols(pts: Array<[number, number]>): { slope: number; intercept: number } {
  const n = pts.length;
  let sx = 0;
  let sy = 0;
  for (const [x, y] of pts) {
    sx += x;
    sy += y;
  }
  const xm = sx / n;
  const ym = sy / n;
  let den = 0;
  let num = 0;
  for (const [x, y] of pts) {
    den += (x - xm) * (x - xm);
    num += (x - xm) * (y - ym);
  }
  const slope = den === 0 ? 0 : num / den;
  return { slope, intercept: ym - slope * xm };
}

function robustFit(daily: number[]): Fit {
  let pts: Array<[number, number]> = [];
  for (let i = 0; i < daily.length; i++) {
    const v = daily[i] as number;
    if (v > 0) pts.push([i, Math.log(v + 1)]);
  }
  if (pts.length < 3) {
    let mx = 0;
    for (const v of daily) if (v > mx) mx = v;
    return { slope: 0, level: mx, npts: pts.length };
  }
  for (let iter = 0; iter < 3; iter++) {
    const { slope, intercept } = ols(pts);
    const resid = pts.map(([x, y]) => Math.abs(y - (intercept + slope * x)));
    const mean = resid.reduce((a, b) => a + b, 0) / resid.length;
    let variance = 0;
    for (const r of resid) variance += (r - mean) * (r - mean);
    const sd = Math.sqrt(variance / resid.length);
    const limit = Math.max(0.35, 2 * sd);
    const kept = pts.filter((_, i) => (resid[i] as number) <= limit);
    if (kept.length >= 3 && kept.length < pts.length) {
      pts = kept;
    } else {
      break;
    }
  }
  const { slope, intercept } = ols(pts);
  const last = daily.length - 1;
  return { slope, level: Math.exp(intercept + slope * last), npts: pts.length };
}

// --- scoring -----------------------------------------------------------------

function scoreGame(g: Game, fit: Fit): number {
  const slope = Math.max(SLOPE_FLOOR, Math.min(SLOPE_CAP, fit.slope));
  const fav = g.favorites / Math.max(1, g.visits);
  const q =
    (0.6 + 0.9 * (Math.min(fav, 0.15) / 0.15)) *
    (0.7 + 0.5 * (Math.min(g.avg_session_min, 25) / 25));
  let proj = 0;
  let lv = fit.level;
  for (let t = 0; t < 30; t++) {
    lv *= 1 + slope * Math.pow(DECAY, t);
    proj += lv;
  }
  return ((g.visits + proj) * q) / BREAKOUT_LINE;
}

function pickCount(drift: number): number {
  if (drift < -0.02) return 0; // nothing-breaks-out week: empty list scores 1
  if (drift > 0.02) return 10; // viral week
  if (drift > -0.004) return 6; // normal week
  return 3; // quiet week
}

function rank(snapshot: Snapshot): string[] {
  const fits = new Map<string, Fit>();
  const drifts: number[] = [];
  for (const g of snapshot.games) {
    const f = robustFit(g.daily_visits);
    fits.set(g.id, f);
    if (g.visits >= ELIGIBLE_MAX) drifts.push(f.slope);
  }
  drifts.sort((a, b) => a - b);
  const drift = drifts.length === 0 ? 0 : (drifts[Math.floor(drifts.length / 2)] as number);

  const scored: Array<{ id: string; score: number }> = [];
  for (const g of snapshot.games) {
    if (g.visits >= ELIGIBLE_MAX) continue;
    const f = fits.get(g.id) as Fit;
    scored.push({ id: g.id, score: scoreGame(g, f) });
  }
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));

  const n = pickCount(drift);
  if (n === 0 || scored.length === 0 || (scored[0] as { score: number }).score < MIN_SCORE) {
    return [];
  }
  const picks: string[] = [];
  for (let i = 0; i < Math.min(n, scored.length); i++) {
    const s = scored[i] as { id: string; score: number };
    if (s.score < MIN_SCORE) break;
    picks.push(s.id);
  }
  return picks;
}

// --- driver ------------------------------------------------------------------

function main(): void {
  let files: string[];
  if (existsSync(INPUT_DIR) && INPUT_DIR.endsWith(".in")) {
    files = [INPUT_DIR];
  } else {
    files = readdirSync(INPUT_DIR)
      .filter((f) => f.endsWith(".in"))
      .sort()
      .map((f) => join(INPUT_DIR, f));
  }
  mkdirSync(OUTPUT_DIR, { recursive: true });
  for (const file of files) {
    const id = basename(file).replace(/\.in$/, "");
    const snapshot = JSON.parse(readFileSync(file, "utf8")) as Snapshot;
    const ranked = rank(snapshot);
    writeFileSync(join(OUTPUT_DIR, `${id}.out`), JSON.stringify({ ranked }) + "\n");
  }
}

main();
