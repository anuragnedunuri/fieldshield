/**
 * @file aggregate.mjs
 * @description Aggregates every run in bench-results/ into a cross-trial report.
 *
 * The unit of analysis is the RUN, not the keystroke. Keystrokes within one
 * browser session share a JIT state, a page lifetime and a background-load
 * condition, so treating 799 of them as independent draws understates
 * uncertainty. Percentiles are therefore reported two ways: pooled across all
 * keystrokes (for the shape of the distribution) and as the median of the
 * per-run values with the observed spread (for the uncertainty).
 *
 * Usage: node e2e/bench/aggregate.mjs
 */

import * as fs from "node:fs";
import * as path from "node:path";

const dir = path.join(process.cwd(), "bench-results");
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .filter((f) => {
    // Skip artifacts from an older harness revision whose manifest predates the
    // build/decomposition fields — mixing schemas would silently drop runs or
    // compare series that are not the same measurement.
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      return Boolean(raw?.manifest?.build?.mode && raw?.idleProbes);
    } catch {
      return false;
    }
  })
  .sort();

const pct = (values, q) => {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
};
const med = (values) => {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const f = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "n/a");

const runs = files.map((name) => {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  const m = raw.manifest;
  const rtt = raw.samples.map((s) => s.rtt);
  const idle = (raw.idleProbes ?? []).map((s) => s.rtt);
  const ping = raw.samples.filter((s) => s.pingDelay !== null);
  const residual = ping.map((s) => s.rtt - s.pingDelay);
  return {
    name,
    build: m.build.mode,
    headless: m.browser.headless,
    frame: m.method.framePeriodMs,
    cpu: m.machine.avgCpuUtilPctDuringRun,
    n: rtt.length,
    rtt,
    idle,
    residual,
    over100: rtt.filter((v) => v > 100).length,
    over50: rtt.filter((v) => v > 50).length,
    atFrame: rtt.filter((v) => Math.round(v * 10) >= Math.round(m.method.framePeriodMs * 10)).length,
  };
});

const key = (r) => `${r.build}/${r.headless ? "headless" : "headed"}`;
const groups = new Map();
for (const r of runs) {
  if (!groups.has(key(r))) groups.set(key(r), []);
  groups.get(key(r)).push(r);
}

const W = 108;
const out = [];
out.push("=".repeat(W));
out.push("FieldShield worker latency — cross-trial aggregate");
out.push("=".repeat(W));
out.push("");

out.push("PER-RUN (keystroke-path latency, ms)");
out.push(
  ["run".padEnd(42), "n".padStart(5), "frame".padStart(7), "cpu%".padStart(6),
   "median".padStart(8), "p95".padStart(7), "p99".padStart(7), "max".padStart(7),
   ">100ms".padStart(7), ">=frame".padStart(8)].join(""),
);
for (const r of runs) {
  out.push(
    [r.name.replace("worker-latency-", "").replace(".json", "").padEnd(42),
     String(r.n).padStart(5), f(r.frame, 2).padStart(7), f(r.cpu).padStart(6),
     f(med(r.rtt)).padStart(8), f(pct(r.rtt, 0.95)).padStart(7),
     f(pct(r.rtt, 0.99)).padStart(7), f(Math.max(...r.rtt)).padStart(7),
     String(r.over100).padStart(7), `${r.atFrame}`.padStart(8)].join(""),
  );
}
out.push("");

for (const [g, rs] of groups) {
  const pooled = rs.flatMap((r) => r.rtt);
  const pooledIdle = rs.flatMap((r) => r.idle);
  const pooledResid = rs.flatMap((r) => r.residual);
  const medians = rs.map((r) => med(r.rtt));
  const p95s = rs.map((r) => pct(r.rtt, 0.95));
  const p99s = rs.map((r) => pct(r.rtt, 0.99));
  const maxes = rs.map((r) => Math.max(...r.rtt));

  out.push("-".repeat(W));
  out.push(`GROUP: ${g}   (${rs.length} run${rs.length > 1 ? "s" : ""}, ${pooled.length} keystrokes total)`);
  out.push("-".repeat(W));
  out.push(`  pooled keystroke-path : median ${f(med(pooled))}  p95 ${f(pct(pooled, 0.95))}  p99 ${f(pct(pooled, 0.99))}  max ${f(Math.max(...pooled))}`);
  out.push(`  per-run median        : ${medians.map((v) => f(v)).join(", ")}   -> median of medians ${f(med(medians))}`);
  out.push(`  per-run p95           : ${p95s.map((v) => f(v)).join(", ")}   -> median ${f(med(p95s))}`);
  out.push(`  per-run p99           : ${p99s.map((v) => f(v)).join(", ")}   -> median ${f(med(p99s))}`);
  out.push(`  per-run max           : ${maxes.map((v) => f(v)).join(", ")}   -> worst ${f(Math.max(...maxes))}`);
  out.push(`  keystrokes >100ms     : ${rs.reduce((a, r) => a + r.over100, 0)} / ${pooled.length}`);
  out.push(`  keystrokes >50ms      : ${rs.reduce((a, r) => a + r.over50, 0)} / ${pooled.length}`);
  if (pooledIdle.length) {
    out.push(`  IDLE CONTROL (true postMessage round trip, n=${pooledIdle.length}):`);
    out.push(`      median ${f(med(pooledIdle), 2)}  p95 ${f(pct(pooledIdle, 0.95), 2)}  p99 ${f(pct(pooledIdle, 0.99), 2)}  max ${f(Math.max(...pooledIdle), 2)}`);
  }
  if (pooledResid.length) {
    out.push(`  RESIDUAL after subtracting main-thread availability (n=${pooledResid.length}):`);
    out.push(`      median ${f(med(pooledResid), 2)}  p95 ${f(pct(pooledResid, 0.95), 2)}  max ${f(Math.max(...pooledResid), 2)}`);
  }
  out.push("");
}

const report = out.join("\n");
console.log(report);
fs.writeFileSync(path.join(dir, "AGGREGATE.txt"), report, "utf8");
