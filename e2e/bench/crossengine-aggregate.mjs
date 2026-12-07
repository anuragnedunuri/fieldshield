/**
 * @file crossengine-aggregate.mjs
 * @description Aggregates ONLY the cross-engine comparative session.
 *
 * Deliberately separate from `aggregate.mjs`. That script groups runs by
 * `build/headless`, which would pool the cross-engine Chromium run together
 * with the committed single-engine Chromium baseline runs and silently mix two
 * different sessions. This one reads only files matching
 * `crossengine-worker-latency-*.json` and groups by ENGINE.
 *
 * Percentiles use nearest-rank with no interpolation, matching `stats.ts`, so
 * every reported value is an observed measurement.
 *
 * Usage: node e2e/bench/crossengine-aggregate.mjs
 */

import * as fs from "node:fs";
import * as path from "node:path";

const dir = path.join(process.cwd(), "bench-results");

const files = fs
  .readdirSync(dir)
  .filter((f) => f.startsWith("crossengine-worker-latency-") && f.endsWith(".json"))
  .sort();

if (files.length === 0) {
  console.log("No cross-engine result files found in bench-results/.");
  process.exit(0);
}

const pct = (values, q) => {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
};
const f = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "n/a");

const runs = files.map((name) => {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  const m = raw.manifest;
  const rtt = raw.samples.map((s) => s.rtt);
  const idle = (raw.idleProbes ?? []).map((s) => s.rtt);
  const cadence = m.results?.achievedCadenceMs ?? {};
  const medians = Object.values(cadence)
    .map((c) => c.median)
    .filter(Number.isFinite);

  return {
    name,
    engine: m.browser.name,
    version: m.browser.version,
    headless: m.browser.headless,
    clockAssumed: m.method.clockResolutionAssumedMs ?? m.method.clockResolutionMs ?? null,
    clockMeasured: m.method.clockResolutionMeasuredMs ?? null,
    clockProbe: m.method.clockProbe ?? null,
    frame: m.method.framePeriodMs,
    cpu: m.machine.avgCpuUtilPctDuringRun,
    wall: m.machine.runWallClockSec,
    n: rtt.length,
    nIdle: idle.length,
    posted: m.counters.posted,
    replied: m.counters.replied,
    orphans: m.counters.orphanUpdates,
    cadenceMin: medians.length ? Math.min(...medians) : NaN,
    cadenceMax: medians.length ? Math.max(...medians) : NaN,
    cadenceByTier: cadence,
    rtt,
    idle,
    over100: rtt.filter((v) => v > 100).length,
    over50: rtt.filter((v) => v > 50).length,
  };
});

const out = [];
const W = 118;
out.push("=".repeat(W));
out.push("CROSS-ENGINE COMPARATIVE SESSION");
out.push("=".repeat(W));
out.push("");

out.push("ENVIRONMENT PER ENGINE");
out.push("-".repeat(W));
out.push(
  ["engine".padEnd(10), "version".padEnd(16), "headless".padEnd(9), "clock(meas)".padStart(12),
   "clock(assumed)".padStart(15), "frame ms".padStart(9), "cpu%".padStart(6), "wall s".padStart(7)].join(""),
);
for (const r of runs) {
  out.push(
    [r.engine.padEnd(10), String(r.version).padEnd(16), String(r.headless).padEnd(9),
     f(r.clockMeasured, 4).padStart(12), f(r.clockAssumed, 4).padStart(15),
     f(r.frame).padStart(9), f(r.cpu, 1).padStart(6), f(r.wall, 0).padStart(7)].join(""),
  );
}
out.push("");
out.push("clock(meas) is the smallest positive delta between consecutive performance.now()");
out.push("readings over a 300ms tight loop, measured per engine. A coarser quantum means every");
out.push("statistic below is granular to that quantum on that engine.");
for (const r of runs) {
  if (r.clockProbe) {
    out.push(
      `  ${r.engine}: ${r.clockProbe.samples} samples, ${r.clockProbe.distinctDeltas} distinct deltas, ` +
        `median positive delta ${f(r.clockProbe.medianPositiveDeltaMs, 4)} ms`,
    );
  }
}
out.push("");

out.push("SAMPLE INTEGRITY");
out.push("-".repeat(W));
out.push(["engine".padEnd(10), "N rtt".padStart(7), "N idle".padStart(8), "posted".padStart(8),
          "replied".padStart(9), "orphans".padStart(9)].join(""));
for (const r of runs) {
  out.push([r.engine.padEnd(10), String(r.n).padStart(7), String(r.nIdle).padStart(8),
            String(r.posted).padStart(8), String(r.replied).padStart(9),
            String(r.orphans).padStart(9)].join(""));
}
out.push("");

out.push("ACHIEVED CADENCE PER TIER (ms, median, measured in-page)");
out.push("-".repeat(W));
const tiers = [...new Set(runs.flatMap((r) => Object.keys(r.cadenceByTier)))];
out.push(["engine".padEnd(10), ...tiers.map((t) => t.padStart(13))].join(""));
for (const r of runs) {
  out.push(
    [r.engine.padEnd(10),
     ...tiers.map((t) => f(r.cadenceByTier[t]?.median, 1).padStart(13))].join(""),
  );
}
out.push("");

out.push("LATENCY (ms)");
out.push("-".repeat(W));
out.push(
  ["engine".padEnd(10), "rtt p50".padStart(9), "rtt p95".padStart(9), "rtt p99".padStart(9),
   "rtt max".padStart(9), "idle p50".padStart(10), "idle p95".padStart(10), "idle p99".padStart(10),
   ">100ms".padStart(9), ">50ms".padStart(8)].join(""),
);
for (const r of runs) {
  const pctOver = r.n ? ((r.over100 / r.n) * 100).toFixed(2) + "%" : "n/a";
  out.push(
    [r.engine.padEnd(10),
     f(pct(r.rtt, 0.5)).padStart(9), f(pct(r.rtt, 0.95)).padStart(9),
     f(pct(r.rtt, 0.99)).padStart(9), f(Math.max(...r.rtt)).padStart(9),
     f(pct(r.idle, 0.5)).padStart(10), f(pct(r.idle, 0.95)).padStart(10),
     f(pct(r.idle, 0.99)).padStart(10),
     pctOver.padStart(9), String(r.over50).padStart(8)].join(""),
  );
}
out.push("");
out.push("Source files:");
for (const r of runs) out.push(`  ${r.name}`);
out.push("=".repeat(W));

const report = out.join("\n");
console.log(report);
fs.writeFileSync(path.join(dir, "CROSSENGINE-AGGREGATE.txt"), report, "utf8");
