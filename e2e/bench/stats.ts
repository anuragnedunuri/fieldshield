/**
 * @file stats.ts
 * @description Percentile, histogram and distribution statistics for the
 * latency benchmark.
 *
 * ─── Estimator choices, stated because a reviewer will ask ──────────────────
 *
 * **Tail percentiles** use the **nearest-rank** method (ISO 80000-2 /
 * "Definition 1"): for a sorted sample of n values, P(q) is the element at
 * index `ceil(q * n) - 1`. No interpolation, so every reported percentile is an
 * actually-observed measurement.
 *
 * A consequence that must be disclosed rather than hidden: `ceil(0.99n) === n`
 * for every `n < 100`, so at those sample sizes **p99 is arithmetically
 * identical to the maximum** and carries no independent information. `Summary`
 * exposes `p99IsMax` and `p99Rank` so the report can say so instead of printing
 * the same order statistic in two columns.
 *
 * **The median** uses the conventional definition — the mean of the two central
 * order statistics for even n — NOT nearest-rank. Nearest-rank would return the
 * lower of the two, biasing the headline statistic systematically downward by
 * up to half a quantisation step.
 *
 * **Standard deviation** uses the sample estimator (n-1 divisor).
 *
 * **Mean and SD are not meaningful for this data.** The measured distribution is
 * a fast path plus a tail spread across roughly one frame period; the mean falls
 * in a sparsely populated region between them and `mean - sd` is negative. They
 * are computed for completeness and flagged in the report. `histogram()`,
 * `bimodalSplit()` and the quantile grid are the honest descriptions of shape.
 *
 * **Zero counts** are reported with a rule-of-three upper bound. Observing 0
 * events in n trials does not establish a zero rate; it bounds it at 3/n at 95%
 * confidence. `ruleOfThree()` computes this.
 *
 * **Clock resolution.** All inputs are differences of `performance.now()`
 * readings, which Chromium clamps to 100µs in a non-cross-origin-isolated page.
 * Values therefore lie on a 0.1ms grid, and comparisons against a threshold must
 * be done on that grid (see `atOrOverFrame`) rather than on raw floats, where
 * IEEE-754 residuals decide boundary cases at random.
 */

/** Clock quantum in ms — Chromium's `performance.now()` clamp. */
export const CLOCK_QUANTUM_MS = 0.1;

/** Snap to the clock grid so threshold comparisons are not decided by float noise. */
const onGrid = (v: number): number => Math.round(v / CLOCK_QUANTUM_MS);

export interface Summary {
  n: number;
  min: number;
  median: number;
  mean: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
  stddev: number;
  /** Interquartile range — robust spread measure for a non-normal sample. */
  iqr: number;
  /** Median absolute deviation. */
  mad: number;
  over100ms: number;
  over50ms: number;
  /** Count at or above one measured frame period, compared on the clock grid. */
  atOrOverFrame: number;
  /** Fraction at or above one frame, as a percent. */
  atOrOverFramePct: number;
  /** 1-based rank of the p99 element. */
  p99Rank: number;
  /** True when p99 is arithmetically the maximum (n < 100) and adds nothing. */
  p99IsMax: boolean;
}

/** Nearest-rank percentile. `q` in [0,1]. Input need not be sorted. */
export function percentile(values: number[], q: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(q * sorted.length);
  const idx = Math.min(Math.max(rank - 1, 0), sorted.length - 1);
  return sorted[idx];
}

/** Conventional median — mean of the two central order statistics for even n. */
export function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** 95% upper bound on an event rate when zero events were observed in n trials. */
export function ruleOfThree(n: number): number {
  return n > 0 ? 3 / n : NaN;
}

export function summarize(values: number[], framePeriodMs = 16.7): Summary {
  const n = values.length;
  if (n === 0) {
    return {
      n: 0, min: NaN, median: NaN, mean: NaN, p50: NaN, p90: NaN, p95: NaN,
      p99: NaN, max: NaN, stddev: NaN, iqr: NaN, mad: NaN, over100ms: 0,
      over50ms: 0, atOrOverFrame: 0, atOrOverFramePct: 0, p99Rank: 0,
      p99IsMax: false,
    };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / n;
  // Sample standard deviation (n-1). At n=1 the estimator is undefined.
  const variance =
    n > 1
      ? values.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / (n - 1)
      : NaN;

  const med = median(sorted);
  const frameGrid = onGrid(framePeriodMs);
  const atOrOverFrame = values.filter((v) => onGrid(v) >= frameGrid).length;
  const p99Rank = Math.ceil(0.99 * n);

  return {
    n,
    min: sorted[0],
    median: med,
    mean,
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted[n - 1],
    stddev: Math.sqrt(variance),
    iqr: percentile(sorted, 0.75) - percentile(sorted, 0.25),
    mad: median(sorted.map((v) => Math.abs(v - med))),
    over100ms: values.filter((v) => v > 100).length,
    over50ms: values.filter((v) => v > 50).length,
    atOrOverFrame,
    atOrOverFramePct: (atOrOverFrame / n) * 100,
    p99Rank,
    p99IsMax: p99Rank >= n,
  };
}

// ─── Distribution shape ──────────────────────────────────────────────────────

export interface HistogramBin {
  loMs: number;
  hiMs: number;
  count: number;
  pct: number;
}

/** Fixed-width histogram. Values at or above `maxMs` land in a final overflow bin. */
export function histogram(
  values: number[],
  binMs = 1,
  maxMs = 40,
): HistogramBin[] {
  const bins: HistogramBin[] = [];
  const n = values.length || 1;
  for (let lo = 0; lo < maxMs; lo += binMs) {
    const hi = lo + binMs;
    const count = values.filter((v) => v >= lo && v < hi).length;
    bins.push({ loMs: lo, hiMs: hi, count, pct: (count / n) * 100 });
  }
  const overflow = values.filter((v) => v >= maxMs).length;
  bins.push({ loMs: maxMs, hiMs: Infinity, count: overflow, pct: (overflow / n) * 100 });
  return bins;
}

/** Dense quantile grid so a reader can reconstruct the ECDF. */
export function quantileGrid(values: number[]): Record<string, number> {
  const qs = [0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99];
  const out: Record<string, number> = {};
  for (const q of qs) out[`p${(q * 100).toFixed(0)}`] = percentile(values, q);
  return out;
}

export interface BimodalSplit {
  antimodeMs: number;
  fastMode: Summary;
  slowMode: Summary;
  fastPct: number;
  slowPct: number;
  /** Wilson 95% CI on the slow-mode proportion. */
  slowPctCI: { lo: number; hi: number };
}

/** Wilson score interval for a binomial proportion, as percentages. */
export function wilson(k: number, n: number, z = 1.96): { lo: number; hi: number } {
  if (n === 0) return { lo: NaN, hi: NaN };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { lo: ((centre - half) / d) * 100, hi: ((centre + half) / d) * 100 };
}

/**
 * Splits a sample at its antimode (the sparsest 1ms bin between the two peaks),
 * searching `[searchLoMs, searchHiMs]`, so each mode can be characterised
 * separately rather than summarised by a mean that falls in the valley.
 */
export function bimodalSplit(
  values: number[],
  framePeriodMs = 16.7,
  searchLoMs = 2,
  searchHiMs = 12,
): BimodalSplit {
  const bins = histogram(values, 1, 40);
  let antimodeMs = searchLoMs;
  let least = Infinity;
  for (const b of bins) {
    if (b.loMs < searchLoMs || b.loMs >= searchHiMs) continue;
    if (b.count < least) {
      least = b.count;
      antimodeMs = b.loMs;
    }
  }
  const fast = values.filter((v) => v < antimodeMs);
  const slow = values.filter((v) => v >= antimodeMs);
  const n = values.length || 1;
  return {
    antimodeMs,
    fastMode: summarize(fast, framePeriodMs),
    slowMode: summarize(slow, framePeriodMs),
    fastPct: (fast.length / n) * 100,
    slowPct: (slow.length / n) * 100,
    slowPctCI: wilson(slow.length, n),
  };
}

/**
 * Bootstrap percentile confidence interval. Deterministic xorshift32 PRNG so
 * the interval is reproducible across runs.
 */
export function bootstrapCI(
  values: number[],
  q: number,
  iterations = 2000,
  ciLevel = 0.95,
  seed = 0x2545f491,
): { lo: number; hi: number; point: number } {
  const n = values.length;
  const point = percentile(values, q);
  if (n < 2) return { lo: NaN, hi: NaN, point };

  let s = seed >>> 0;
  const rand = () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0x100000000;
  };

  const estimates: number[] = [];
  const resample = new Array<number>(n);
  for (let i = 0; i < iterations; i++) {
    for (let j = 0; j < n; j++) resample[j] = values[Math.floor(rand() * n)];
    estimates.push(percentile(resample, q));
  }
  estimates.sort((a, b) => a - b);
  const alpha = (1 - ciLevel) / 2;
  return {
    point,
    lo: estimates[Math.floor(alpha * iterations)],
    hi: estimates[Math.min(iterations - 1, Math.ceil((1 - alpha) * iterations))],
  };
}

// ─── Formatting ──────────────────────────────────────────────────────────────

/**
 * Latency values print to 1 decimal — the clock quantum. Printing 3 decimals
 * from a 100µs-quantised clock implies microsecond precision the instrument
 * does not have.
 */
export function fmt(v: number, dp = 1): string {
  return Number.isFinite(v) ? v.toFixed(dp) : "n/a";
}

const COLS = [36, 5, 8, 9, 8, 8, 8, 9, 8, 8];

export const SUMMARY_HEADER = [
  "series".padEnd(COLS[0]),
  "n".padStart(COLS[1]),
  "min".padStart(COLS[2]),
  "median".padStart(COLS[3]),
  "iqr".padStart(COLS[4]),
  "p90".padStart(COLS[5]),
  "p95".padStart(COLS[6]),
  "p99".padStart(COLS[7]),
  "max".padStart(COLS[8]),
  ">=frame".padStart(COLS[9]),
].join("");

export function summaryRow(label: string, s: Summary): string {
  // p99 is suffixed with '=' when it is arithmetically the max (n < 100), so the
  // column cannot be read as an independent statistic.
  const p99 = s.n === 0 ? "n/a" : `${fmt(s.p99)}${s.p99IsMax ? "=" : ""}`;
  return [
    label.padEnd(COLS[0]),
    String(s.n).padStart(COLS[1]),
    fmt(s.min).padStart(COLS[2]),
    fmt(s.median).padStart(COLS[3]),
    fmt(s.iqr).padStart(COLS[4]),
    fmt(s.p90).padStart(COLS[5]),
    fmt(s.p95).padStart(COLS[6]),
    p99.padStart(COLS[7]),
    fmt(s.max).padStart(COLS[8]),
    `${s.atOrOverFramePct.toFixed(0)}%`.padStart(COLS[9]),
  ].join("");
}

/**
 * Cadence table header. Deliberately omits any latency-threshold column — for an
 * inter-keystroke interval a value above 100ms is the intended cadence, not an
 * outlier, so reusing the latency header there reads as a threshold violation
 * that does not exist.
 */
export const CADENCE_HEADER = [
  "series".padEnd(COLS[0]),
  "n".padStart(COLS[1]),
  "min".padStart(COLS[2]),
  "median".padStart(COLS[3]),
  "mean".padStart(COLS[4]),
  "p95".padStart(COLS[5]),
  "max".padStart(COLS[6]),
  "sd".padStart(COLS[7]),
].join("");

export function cadenceRow(label: string, s: Summary): string {
  return [
    label.padEnd(COLS[0]),
    String(s.n).padStart(COLS[1]),
    fmt(s.min).padStart(COLS[2]),
    fmt(s.median).padStart(COLS[3]),
    fmt(s.mean).padStart(COLS[4]),
    fmt(s.p95).padStart(COLS[5]),
    fmt(s.max).padStart(COLS[6]),
    fmt(s.stddev).padStart(COLS[7]),
  ].join("");
}

/** ASCII histogram for the console report. */
export function histogramLines(bins: HistogramBin[], width = 58): string[] {
  const peak = Math.max(...bins.map((b) => b.count), 1);
  return bins
    .filter((b) => b.count > 0)
    .map((b) => {
      const range = Number.isFinite(b.hiMs)
        ? `${b.loMs.toFixed(0)}-${b.hiMs.toFixed(0)}ms`
        : `>=${b.loMs.toFixed(0)}ms`;
      const bar = "#".repeat(Math.max(1, Math.round((b.count / peak) * width)));
      return `  ${range.padStart(10)} | ${String(b.count).padStart(4)} ${b.pct.toFixed(1).padStart(5)}%  ${bar}`;
    });
}
