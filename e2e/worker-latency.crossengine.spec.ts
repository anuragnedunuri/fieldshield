/**
 * @file worker-latency.bench.spec.ts
 * @description Measures FieldShield's per-keystroke Worker `postMessage`
 * round-trip latency under realistic typing cadence.
 *
 * This is a measurement harness, not a pass/fail test. It asserts only on the
 * *integrity of the measurement* (every request matched a reply, no orphaned
 * replies, sample size met). It deliberately does NOT assert a latency budget —
 * the numbers are the output.
 *
 * ─── Three series, because one number would be misleading ───────────────────
 *
 *   rtt        keystroke -> UPDATE handler entry. What the user waits. Includes
 *              main-thread event-loop delay, so it is NOT pure IPC cost.
 *   pingDelay  main-thread availability at the same instant, measured with a
 *              zero-work MessagePort message. The control for `rtt`.
 *   idleRtt    PROCESS posted directly to the worker from an idle main thread.
 *              This is the only series that may be called "postMessage
 *              round-trip cost" without qualification.
 *
 * Run via the dedicated config, which controls dev-vs-production build:
 *   npx playwright test --config=playwright.bench.config.ts                 (prod)
 *   BENCH_BUILD=dev npx playwright test --config=playwright.bench.config.ts (dev)
 *   npx playwright test --config=playwright.bench.config.ts --headed
 *   npx playwright test --config=playwright.bench.config.ts --repeat-each=3
 *
 * Raw per-keystroke samples and the environment manifest are written to
 * `bench-results/worker-latency-<build>-<mode>-r<n>.json`.
 */

import { test, expect, type Page } from "@playwright/test";
import { installInstrumentation, type LatencySample } from "./bench/instrument";
import {
  summarize,
  summaryRow,
  SUMMARY_HEADER,
  cadenceRow,
  CADENCE_HEADER,
  percentile,
  histogram,
  histogramLines,
  quantileGrid,
  bimodalSplit,
  bootstrapCI,
  ruleOfThree,
  wilson,
  fmt,
  CLOCK_QUANTUM_MS,
  type Summary,
} from "./bench/stats";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// ─── Field selectors ─────────────────────────────────────────────────────────
//
// Targeted precisely rather than reusing e2e/helpers.ts FIELDS, because
// `input[aria-label*="SSN"]` matches the a11y-mode "Emergency Contact SSN"
// field, not the standard-mode "Social Security Number" field. a11y-mode
// fields render no mask layer, so they are excluded from this benchmark.
//
// aria-label is suffixed at runtime with "— protected input" or
// "— sensitive data detected", so all selectors use substring matching.
const SEL = {
  /** Short numeric — input, standard mode. */
  ssn: 'input[aria-label*="Social Security Number"]',
  /** Longer alphanumeric — input, standard mode + a custom pattern. */
  apiKey: 'input[aria-label*="Internal API Key"]',
  /** Long free text — textarea, standard mode. */
  clinicalNotes: 'textarea[aria-label*="Clinical Notes"]',
} as const;

// ─── Sample text ─────────────────────────────────────────────────────────────

/** Short numeric field. Matches the built-in SSN pattern once complete. */
const SSN = "123-45-6789";

/** Longer alphanumeric — a realistic medication order line. */
const MEDICATION = "Hydrochlorothiazide 25mg PO QD";

/**
 * Long free-text clinical note. Contains a phone number and an email address
 * so the worker's regex set actually matches during the scan — a clean string
 * would understate the cost of the masking `replace()` pass.
 */
const NOTE_LONG =
  "Patient presents with intermittent chest discomfort over the past three " +
  "weeks, worse on exertion. Denies syncope or dyspnea at rest. Reachable at " +
  "555-0142 or jdoe@example.com for follow-up scheduling and lab results.";

/** Shorter free-text note used for the slower runs. */
const NOTE_SHORT =
  "Follow-up visit scheduled. Reports improved exertional tolerance. " +
  "No new complaints. Contact 555-0142 with results.";

/** Payload lengths exercised by the idle control probe. */
const PROBE_LENGTHS = [1, 11, 30, 60, 120, 200];
/** Repetitions of the probe sweep, for a usable n per length. */
const PROBE_REPS = 5;

// ─── Phase plan ──────────────────────────────────────────────────────────────

interface Phase {
  label: string;
  selector: string;
  text: string;
  reps: number;
  /**
   * Requested inter-keystroke delay passed to Playwright. This is a LOWER BOUND
   * only — CDP dispatch adds roughly 10-12ms per keystroke on this host, so the
   * achieved cadence is measured in-page and reported separately.
   */
  delayMs: number;
}

/**
 * Three cadence tiers.
 *
 * `fast` targets the fast end of the requested 30-50ms band (a ~100+ WPM
 * typist); `rapid` lands mid-band; `mod` at ~125ms (~35 WPM) is the contrast
 * case that shows whether latency is cadence-sensitive at all.
 *
 * Requested delays are set BELOW the target achieved cadence to compensate for
 * measured CDP dispatch overhead.
 */
const PHASES: Phase[] = [
  // ── Fast cadence — target ~32ms achieved ──
  { label: "fast/ssn",   selector: SEL.ssn,           text: SSN,        reps: 6, delayMs: 20 },
  { label: "fast/med",   selector: SEL.apiKey,        text: MEDICATION, reps: 3, delayMs: 20 },
  { label: "fast/note",  selector: SEL.clinicalNotes, text: NOTE_LONG,  reps: 1, delayMs: 20 },
  // ── Rapid cadence — target ~47ms achieved ──
  { label: "rapid/ssn",  selector: SEL.ssn,           text: SSN,        reps: 4, delayMs: 35 },
  { label: "rapid/med",  selector: SEL.apiKey,        text: MEDICATION, reps: 2, delayMs: 35 },
  { label: "rapid/note", selector: SEL.clinicalNotes, text: NOTE_SHORT, reps: 1, delayMs: 35 },
  // ── Moderate cadence — target ~125ms achieved ──
  { label: "mod/ssn",    selector: SEL.ssn,           text: SSN,        reps: 3, delayMs: 110 },
  { label: "mod/med",    selector: SEL.apiKey,        text: MEDICATION, reps: 2, delayMs: 110 },
  { label: "mod/note",   selector: SEL.clinicalNotes, text: NOTE_SHORT, reps: 1, delayMs: 110 },
];

const PLANNED_KEYSTROKES = PHASES.reduce(
  (acc, p) => acc + p.text.length * p.reps,
  0,
);

// ─── CPU sampling ────────────────────────────────────────────────────────────

interface CpuSnapshot {
  idle: number;
  total: number;
}

/** Cumulative CPU times across all cores, in ms since boot. */
function cpuSnapshot(): CpuSnapshot {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    for (const key of Object.keys(cpu.times) as (keyof typeof cpu.times)[]) {
      total += cpu.times[key];
    }
    idle += cpu.times.idle;
  }
  return { idle, total };
}

/** Average whole-machine CPU utilisation between two snapshots, as a percent. */
function cpuUtilBetween(a: CpuSnapshot, b: CpuSnapshot): number {
  const idleDelta = b.idle - a.idle;
  const totalDelta = b.total - a.total;
  if (totalDelta <= 0) return NaN;
  return (1 - idleDelta / totalDelta) * 100;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function setLabel(page: Page, label: string): Promise<void> {
  await page.evaluate((l) => window.__fsBench.setLabel(l), label);
}

/**
 * Clear a field under the reserved "__clear" label. Clearing posts a PROCESS
 * like any other edit, so it must stay inside the FIFO queue — it is tagged and
 * filtered at analysis time rather than suppressed, because conditional
 * enqueuing would desynchronise the request/reply correlation.
 */
async function clearField(page: Page, selector: string): Promise<void> {
  await setLabel(page, "__clear");
  await page.locator(selector).click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Delete");
  await page.waitForTimeout(150);
}

// ─── Test ────────────────────────────────────────────────────────────────────

test("FieldShield worker postMessage round-trip latency", async ({
  page,
  browser,
  browserName,
}, testInfo) => {
  // ~800 keystrokes plus an idle probe sweep, all with real delays.
  test.setTimeout(10 * 60 * 1000);

  // ── Block third-party RUM before anything loads ────────────────────────────
  //
  // src/main.tsx wires @vercel/analytics `inject()` and <SpeedInsights />.
  // Speed Insights measures INP, which means it registers a PerformanceObserver
  // against the very keydown/input events being timed here, on the very main
  // thread whose availability dominates the slow mode. `inject()` additionally
  // performs a network fetch and script eval at an uncontrolled point mid-run —
  // exactly the kind of event that manufactures a tail sample.
  //
  // Blocked rather than removed so the measured bundle stays byte-identical to
  // the shipped one. The block is recorded in the manifest.
  const blockedRequests: string[] = [];
  await page.route(
    (url) =>
      url.hostname.includes("vercel-scripts.com") ||
      url.hostname.includes("vercel-insights.com") ||
      url.pathname.startsWith("/_vercel"),
    (route) => {
      blockedRequests.push(route.request().url());
      return route.abort();
    },
  );

  await page.addInitScript(installInstrumentation);
  await page.goto("/");

  // Wait for the app to mount and the workers to be constructed + configured.
  await page.locator(SEL.ssn).waitFor({ state: "visible" });
  await page.locator(SEL.clinicalNotes).waitFor({ state: "visible" });
  await page.waitForTimeout(700);

  // attach() also measures the real frame period from 120 rAF deltas, so the
  // frame threshold is a measurement rather than a hard-coded 16.7.
  const mappedLayers = await page.evaluate(() => window.__fsBench.attach());
  expect(
    mappedLayers,
    "mask layers must be mapped to workers for DOM-commit timing",
  ).toBeGreaterThan(0);

  const framePeriodMs = (await page.evaluate(() => window.__fsBench.counters()))
    .framePeriodMs;

  // ── Clock resolution, measured per engine ─────────────────────────────────
  //
  // The Chromium harness assumes a 100us `performance.now()` clamp. Firefox and
  // WebKit clamp differently, and some builds add jitter rather than a fixed
  // quantum. The clamp sets the granularity of every statistic below, so it is
  // MEASURED here rather than assumed. Sampled in a tight loop for 300ms; the
  // smallest positive delta between consecutive readings is the quantum.
  const clockProbe = await page.evaluate(() => {
    const deltas: number[] = [];
    let prev = performance.now();
    const deadline = prev + 300;
    while (performance.now() < deadline) {
      const t = performance.now();
      const d = t - prev;
      if (d > 0) {
        deltas.push(d);
        prev = t;
      }
    }
    if (deltas.length === 0) {
      return { minPositiveDeltaMs: null, medianPositiveDeltaMs: null, distinctDeltas: 0, samples: 0 };
    }
    const sorted = [...deltas].sort((a, b) => a - b);
    const distinct = new Set(deltas.map((d) => d.toFixed(6))).size;
    return {
      minPositiveDeltaMs: sorted[0],
      medianPositiveDeltaMs: sorted[Math.floor(sorted.length / 2)],
      distinctDeltas: distinct,
      samples: deltas.length,
    };
  });

  // ── Environment capture ────────────────────────────────────────────────────
  //
  // Headlessness comes from the resolved Playwright config, NOT the user agent.
  // Chrome's modern headless mode reports an ordinary UA string with no
  // "Headless" token, so UA sniffing silently mislabels every headless run.
  const isHeadless = testInfo.project.use.headless !== false;

  const userAgent = await page.evaluate(() => navigator.userAgent);
  const hardwareConcurrency = await page.evaluate(
    () => navigator.hardwareConcurrency,
  );
  const buildMode = process.env.BENCH_BUILD === "dev" ? "dev" : "prod";

  const cpuBefore = cpuSnapshot();
  const wallStart = Date.now();

  // ── Warm-up ────────────────────────────────────────────────────────────────
  //
  // Discarded. Covers one-time costs that are not steady-state per-keystroke
  // latency: worker script parse/compile, first RegExp compile and execution,
  // V8 tier-up of the scan loop, and React's first mask-layer commit.
  //
  // Every field is warmed, not just the first. Each FieldShieldInput owns a
  // separate Worker — a separate V8 isolate with its own compiled RegExp set
  // and its own JIT state — so warming one does nothing for the others. The
  // single empty-string PROCESS that `clearField` produces does not count as
  // warm-up: `test("")` returns immediately for every pattern and `replace()`
  // is never reached, so irregexp is never exercised on real input.
  for (const [sel, txt] of [
    [SEL.ssn, "000-00-0000"],
    [SEL.apiKey, "Warmupmedication 100mg PO BID"],
    [SEL.clinicalNotes, NOTE_LONG],
  ] as const) {
    await clearField(page, sel);
    await setLabel(page, "__warmup");
    await page.locator(sel).click();
    await page.keyboard.type(txt, { delay: 12 });
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(300);

  // ── Measured phases ────────────────────────────────────────────────────────
  for (const phase of PHASES) {
    for (let rep = 0; rep < phase.reps; rep++) {
      await clearField(page, phase.selector);
      await page.locator(phase.selector).click();
      await setLabel(page, phase.label);
      await page.keyboard.type(phase.text, { delay: phase.delayMs });
      // Let the tail of the queue drain before the label changes.
      await page.waitForTimeout(200);
    }
  }

  // ── Idle control probe ─────────────────────────────────────────────────────
  //
  // The isolating measurement. PROCESS is posted directly to each worker from a
  // setTimeout on an otherwise idle main thread — no keystroke, no input-event
  // task in progress, no pending render — and spaced 150ms apart so the previous
  // update has fully committed. What remains in the round trip is structured
  // clone, worker dispatch, the regex scan, and the reply. This is the series
  // that can honestly be called postMessage cost.
  await setLabel(page, "__preprobe");
  await clearField(page, SEL.ssn);
  await page.waitForTimeout(400);

  const probeTexts: string[] = [];
  for (let r = 0; r < PROBE_REPS; r++) {
    for (const len of PROBE_LENGTHS) {
      probeTexts.push(NOTE_LONG.slice(0, len).padEnd(len, "x"));
    }
  }
  await page.evaluate(
    ([texts, spacing]) =>
      window.__fsBench.probeIdle(texts as string[], spacing as number),
    [probeTexts, 150] as const,
  );

  await setLabel(page, "__done");
  // Allow outstanding rAF and MutationObserver callbacks to land.
  await page.waitForTimeout(1200);

  const wallEnd = Date.now();
  const cpuAfter = cpuSnapshot();

  // ── Collect ────────────────────────────────────────────────────────────────
  const samples: LatencySample[] = await page.evaluate(() =>
    window.__fsBench.dump(),
  );
  const counters = await page.evaluate(() => window.__fsBench.counters());
  const browserVersion = browser.version();

  // ── Measurement-integrity assertions ───────────────────────────────────────
  //
  // These guard the validity of the numbers, not the performance of the code.
  expect(
    counters.orphanUpdates,
    "an UPDATE arrived with no outstanding PROCESS — FIFO correlation broke, " +
      "so all latency figures from this run are untrustworthy",
  ).toBe(0);
  expect(
    counters.posted - counters.replied,
    "every PROCESS should have been matched to exactly one UPDATE",
  ).toBe(0);
  // The frame period is a supporting statistic, not the measurement. If it could
  // not be sampled (the dev server can go long enough without painting that the
  // requested frames never arrive), the latency series remain valid and only the
  // frame-threshold columns are unavailable. Record that rather than failing the
  // run, so the reader can see which statistic is missing and why.
  const framePeriodMeasured = Number.isFinite(framePeriodMs) && framePeriodMs > 0;
  if (!framePeriodMeasured) {
    console.warn(
      "[bench] frame period could not be measured; frame-threshold columns " +
        "will read 0 and should be disregarded for this run.",
    );
  }

  const measured = samples.filter((s) => !s.label.startsWith("__"));
  const probes = samples.filter((s) => s.label.startsWith("__probe/"));
  expect(
    measured.length,
    `expected at least 500 measured keystrokes, planned ${PLANNED_KEYSTROKES}`,
  ).toBeGreaterThanOrEqual(500);

  const S = (v: number[]) => summarize(v, framePeriodMs);

  // ── Achieved cadence (per phase) ───────────────────────────────────────────
  //
  // Playwright's `delay` option is a lower bound applied by the driver, so the
  // real inter-keystroke interval is measured in-page from consecutive t0s.
  // The seam between repetitions (clear + click + 200ms settle) is excluded at
  // 2x the requested delay — loose enough to keep genuine jitter, tight enough
  // to drop the ~500ms seams.
  const cadence: Record<string, Summary> = {};
  for (const phase of PHASES) {
    const inPhase = measured
      .filter((s) => s.label === phase.label)
      .sort((a, b) => a.t0 - b.t0);
    const gaps: number[] = [];
    for (let i = 1; i < inPhase.length; i++) {
      const gap = inPhase[i].t0 - inPhase[i - 1].t0;
      if (gap < Math.max(phase.delayMs * 2, 90)) gaps.push(gap);
    }
    cadence[phase.label] = S(gaps);
  }

  // ── Summaries ──────────────────────────────────────────────────────────────
  const rtt = measured.map((s) => s.rtt);
  const tiers = {
    fast: measured.filter((s) => s.label.startsWith("fast/")),
    rapid: measured.filter((s) => s.label.startsWith("rapid/")),
    mod: measured.filter((s) => s.label.startsWith("mod/")),
  };

  const overall = S(rtt);
  const byLabel: Record<string, Summary> = {};
  for (const phase of PHASES) {
    byLabel[phase.label] = S(
      measured.filter((s) => s.label === phase.label).map((s) => s.rtt),
    );
  }

  // ── Decomposition: how much of rtt is main-thread unavailability? ──────────
  const withPing = measured.filter((s) => s.pingDelay !== null);
  const pingSummary = S(withPing.map((s) => s.pingDelay as number));
  const residual = withPing.map((s) => s.rtt - (s.pingDelay as number));
  const residualSummary = S(residual);

  // ── Idle control probe results ─────────────────────────────────────────────
  const idleSummary = S(probes.map((s) => s.rtt));
  const idleByLen: Record<string, Summary> = {};
  for (const len of PROBE_LENGTHS) {
    const vals = probes
      .filter((s) => s.label === `__probe/${len}`)
      .map((s) => s.rtt);
    if (vals.length > 0) idleByLen[`len ${len}`] = S(vals);
  }

  const withDom = measured.filter((s) => s.toDom !== null);
  const withFrame = measured.filter((s) => s.toFrame !== null);
  const domSummary = S(withDom.map((s) => s.toDom as number));
  const frameSummary = S(withFrame.map((s) => s.toFrame as number));

  // Latency vs. payload length on the keystroke path, stratified by cadence
  // tier. Pooling would confound length with cadence: only the free-text field
  // produces long payloads, and cadence dominates this dataset.
  const buckets: [string, number, number][] = [
    ["len 1-10", 1, 10],
    ["len 11-30", 11, 30],
    ["len 31-60", 31, 60],
    ["len 61-120", 61, 120],
    ["len 121-250", 121, 250],
  ];
  const byLenByTier: Record<string, Record<string, Summary>> = {};
  for (const [tierName, tierSamples] of Object.entries(tiers)) {
    const inner: Record<string, Summary> = {};
    for (const [name, lo, hi] of buckets) {
      const vals = tierSamples
        .filter((s) => s.textLen >= lo && s.textLen <= hi)
        .map((s) => s.rtt);
      if (vals.length > 0) inner[name] = S(vals);
    }
    byLenByTier[tierName] = inner;
  }

  const hist = histogram(rtt, 1, 40);
  const split = bimodalSplit(rtt, framePeriodMs);
  const ciP95 = bootstrapCI(rtt, 0.95);
  const ciP99 = bootstrapCI(rtt, 0.99);
  const ciMedian = bootstrapCI(rtt, 0.5);
  const cpuUtil = cpuUtilBetween(cpuBefore, cpuAfter);

  const over100Bound = overall.over100ms === 0 ? ruleOfThree(overall.n) : NaN;
  const over50Bound = overall.over50ms === 0 ? ruleOfThree(overall.n) : NaN;

  const manifest = {
    capturedAt: new Date().toISOString(),
    repeatIndex: testInfo.repeatEachIndex,
    build: {
      mode: buildMode,
      description:
        buildMode === "prod"
          ? "production Vite build (minified React, StrictMode is a no-op), served by vite preview"
          : "Vite dev server, React development build with StrictMode double-mounting",
      baseURL: testInfo.project.use.baseURL,
      thirdPartyRumBlocked: {
        blocked: true,
        why:
          "@vercel/analytics inject() and <SpeedInsights /> are wired in " +
          "src/main.tsx. Speed Insights observes event timing on the same " +
          "input events and main thread being measured; inject() fetches and " +
          "evaluates a script mid-run. Both are first-order confounds for a " +
          "main-thread-availability measurement.",
        requestsBlocked: blockedRequests.length,
        urls: blockedRequests,
      },
    },
    browser: {
      name: browserName,
      version: browserVersion,
      userAgent,
      headless: isHeadless,
      headlessSource: "resolved Playwright config (NOT user-agent sniffing)",
      channel: testInfo.project.use.channel ?? "(bundled chromium)",
    },
    playwright: {
      version: (
        JSON.parse(
          fs.readFileSync(
            path.join(process.cwd(), "node_modules", "@playwright", "test", "package.json"),
            "utf8",
          ),
        ) as { version: string }
      ).version,
    },
    machine: {
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      cpuCores: os.cpus().length,
      hardwareConcurrencyInPage: hardwareConcurrency,
      totalMemGB: +(os.totalmem() / 1024 ** 3).toFixed(2),
      freeMemGB: +(os.freemem() / 1024 ** 3).toFixed(2),
      node: process.version,
      avgCpuUtilPctDuringRun: +cpuUtil.toFixed(2),
      runWallClockSec: +((wallEnd - wallStart) / 1000).toFixed(1),
    },
    method: {
      rtt:
        "t1 - t0, t0 = worker.postMessage({type:'PROCESS'}) on the keystroke " +
        "path, t1 = first statement of the UPDATE handler. Includes structured " +
        "clone both ways, worker queue wait, regex scan, AND main-thread " +
        "event-loop wait. NOT pure IPC — see pingDelay and idleRtt.",
      pingDelay:
        "delivery delay of a zero-work MessagePort message posted at t0. " +
        "Approximates main-thread availability delay. Caveat: MessagePort and " +
        "Worker tasks are not guaranteed to share a queue/priority in Chromium.",
      idleRtt:
        "PROCESS posted directly to the worker from setTimeout on an idle main " +
        "thread, 150ms apart, no keystroke and no concurrent React work. The " +
        "only series that isolates IPC + regex scan cost.",
      clock: "performance.now() inside the page",
      /** Assumed Chromium quantum, retained so the two can be compared. */
      clockResolutionAssumedMs: CLOCK_QUANTUM_MS,
      /** MEASURED per engine. See clockProbe for the raw sampling. */
      clockResolutionMeasuredMs: clockProbe.minPositiveDeltaMs,
      clockProbe,
      clockNote:
        "clockResolutionMeasuredMs is the smallest positive delta between " +
        "consecutive performance.now() readings over a 300ms tight loop. " +
        "Chromium clamps to 100us in a non-cross-origin-isolated context; " +
        "Firefox and WebKit clamp differently and may add jitter, in which " +
        "case distinctDeltas will be large and the quantum is not a fixed " +
        "grid. Threshold comparisons in stats.ts still use the Chromium " +
        "0.1ms grid constant, so on engines with a coarser quantum the " +
        "frame-threshold counts are granular to that engine's clamp.",
      framePeriodMs,
      framePeriodSource: "median of 120 consecutive requestAnimationFrame deltas",
      percentileMethod:
        "nearest-rank for tail percentiles; conventional (mean of two central " +
        "order statistics) for the median; sample SD with n-1 divisor",
      p99Caveat:
        "for n < 100, nearest-rank p99 is arithmetically the maximum. Rows " +
        "where this holds are marked with '=' in the p99 column.",
      correlation: "per-worker FIFO (one UPDATE per PROCESS, ordered queue)",
      warmupDiscarded: true,
      warmupCoversAllFields: true,
    },
    counters,
    sampleSize: {
      plannedKeystrokes: PLANNED_KEYSTROKES,
      measuredKeystrokes: measured.length,
      idleProbeSamples: probes.length,
      totalIncludingSetup: samples.length,
      fastCadence: tiers.fast.length,
      rapidCadence: tiers.rapid.length,
      moderateCadence: tiers.mod.length,
      withPingDecomposition: withPing.length,
      withDomCommitTiming: withDom.length,
      domCoalescedNotCounted: counters.domCoalesced,
      withFrameTiming: withFrame.length,
    },
    results: {
      overallRtt: overall,
      quantileGrid: quantileGrid(rtt),
      confidenceIntervals: {
        note: "bootstrap percentile CI, 2000 resamples, 95% level, deterministic seed",
        median: ciMedian,
        p95: ciP95,
        p99: ciP99,
      },
      zeroCountUpperBounds: {
        note: "rule of three: 0 events in n trials bounds the rate at 3/n, 95% confidence",
        over100msRateUpperBoundPct: Number.isFinite(over100Bound)
          ? +(over100Bound * 100).toFixed(3)
          : null,
        over50msRateUpperBoundPct: Number.isFinite(over50Bound)
          ? +(over50Bound * 100).toFixed(3)
          : null,
      },
      decomposition: {
        note:
          "rtt = main-thread availability delay + worker/transport residual. " +
          "The residual is the part attributable to postMessage and the scan.",
        mainThreadAvailability: pingSummary,
        residualAfterSubtractingAvailability: residualSummary,
      },
      idleControl: {
        note: "idle main thread, no keystroke — isolates IPC + regex scan",
        overall: idleSummary,
        byPayloadLength: idleByLen,
      },
      distribution: {
        histogramBins1ms: hist,
        bimodal: split,
      },
      byTier: {
        fast: S(tiers.fast.map((s) => s.rtt)),
        rapid: S(tiers.rapid.map((s) => s.rtt)),
        moderate: S(tiers.mod.map((s) => s.rtt)),
      },
      byPhase: byLabel,
      byPayloadLengthStratifiedByCadence: byLenByTier,
      keystrokeToDomCommit: domSummary,
      keystrokeToFrameReady: frameSummary,
      achievedCadenceMs: cadence,
    },
  };

  // ── Persist ────────────────────────────────────────────────────────────────
  const outDir = path.join(process.cwd(), "bench-results");
  fs.mkdirSync(outDir, { recursive: true });
  const mode = isHeadless ? "headless" : "headed";
  // Engine-suffixed and session-labelled so this comparative session cannot
  // overwrite or renumber the committed single-engine Chromium runs.
  const stem = `crossengine-worker-latency-${browserName}-${buildMode}-${mode}-r${testInfo.repeatEachIndex}`;
  const outFile = path.join(outDir, `${stem}.json`);
  fs.writeFileSync(
    outFile,
    JSON.stringify({ manifest, samples: measured, idleProbes: probes }, null, 2),
  );

  // ── Report ─────────────────────────────────────────────────────────────────
  const L: string[] = [];
  const rule = "=".repeat(112);
  const sub = "-".repeat(112);

  L.push("");
  L.push(rule);
  L.push("FieldShield — per-keystroke Worker postMessage latency");
  L.push(rule);
  L.push(`build            : ${buildMode.toUpperCase()} — ${manifest.build.description}`);
  L.push(`base url         : ${manifest.build.baseURL}`);
  L.push(`browser          : ${browserName} ${browserVersion}`);
  L.push(`display mode     : ${mode.toUpperCase()}  (from resolved config, not UA sniffing)`);
  L.push(`user agent       : ${userAgent}`);
  L.push(`playwright       : ${manifest.playwright.version}`);
  L.push(`machine          : ${manifest.machine.cpuModel}`);
  L.push(`                   ${manifest.machine.cpuCores} logical cores, ${manifest.machine.totalMemGB} GB RAM, ${manifest.machine.freeMemGB} GB free`);
  L.push(`os               : ${manifest.machine.platform} (${manifest.machine.arch}), node ${manifest.machine.node}`);
  L.push(`cpu during run   : ${fmt(cpuUtil)}% avg whole-machine utilisation over ${manifest.machine.runWallClockSec}s wall clock`);
  L.push(`workers created  : ${counters.workers}; mask layers mapped: ${counters.mappedLayers}`);
  L.push(
    `frame period     : ${
      framePeriodMeasured
        ? `${fmt(framePeriodMs, 2)} ms (measured, median of 120 rAF deltas)`
        : "NOT MEASURABLE on this run — frame-threshold columns are unavailable"
    }`,
  );
  L.push(
    `clock resolution : MEASURED ${clockProbe.minPositiveDeltaMs === null ? "n/a" : fmt(clockProbe.minPositiveDeltaMs, 4)} ms ` +
      `(min positive delta, ${clockProbe.samples} samples, ${clockProbe.distinctDeltas} distinct); ` +
      `assumed ${CLOCK_QUANTUM_MS} ms`,
  );
  L.push(`3rd-party RUM    : BLOCKED (${blockedRequests.length} requests aborted)`);
  L.push(`repeat index     : ${testInfo.repeatEachIndex}`);
  L.push("");
  L.push(
    `sample size      : ${measured.length} measured keystrokes ` +
      `(fast ${tiers.fast.length} / rapid ${tiers.rapid.length} / moderate ${tiers.mod.length})`,
  );
  L.push(`idle probes      : ${probes.length}   total incl. warm-up + clears: ${samples.length}`);
  L.push(`PROCESS posted   : ${counters.posted}   UPDATE matched: ${counters.replied}   orphans: ${counters.orphanUpdates}`);
  L.push("");
  L.push(sub);
  L.push("[A] KEYSTROKE-PATH LATENCY (ms) — what the user waits");
  L.push("    postMessage -> UPDATE handler entry. INCLUDES main-thread event-loop wait.");
  L.push(sub);
  L.push(SUMMARY_HEADER);
  L.push(summaryRow("ALL", overall));
  L.push(summaryRow(`  fast tier (~${fmt(cadence["fast/note"]?.median ?? NaN, 0)}ms cadence)`, manifest.results.byTier.fast));
  L.push(summaryRow(`  rapid tier (~${fmt(cadence["rapid/note"]?.median ?? NaN, 0)}ms cadence)`, manifest.results.byTier.rapid));
  L.push(summaryRow(`  moderate tier (~${fmt(cadence["mod/note"]?.median ?? NaN, 0)}ms cadence)`, manifest.results.byTier.moderate));
  L.push("");
  for (const phase of PHASES) {
    L.push(summaryRow(`  ${phase.label}`, byLabel[phase.label]));
  }
  L.push("");
  L.push(`  '=' on p99 means n<100, where nearest-rank p99 IS the max and adds no information.`);
  L.push(`  95% bootstrap CI  median [${fmt(ciMedian.lo)}, ${fmt(ciMedian.hi)}]  p95 [${fmt(ciP95.lo)}, ${fmt(ciP95.hi)}]  p99 [${fmt(ciP99.lo)}, ${fmt(ciP99.hi)}]`);
  L.push(`  mean ${fmt(overall.mean)} / sd ${fmt(overall.stddev)} — NOT a typical value; the distribution is not unimodal (see [D]).`);
  L.push("");
  L.push(sub);
  L.push("[B] DECOMPOSITION — how much of [A] is main-thread unavailability?");
  L.push(sub);
  L.push(SUMMARY_HEADER);
  L.push(summaryRow(`  main-thread availability delay (n=${withPing.length})`, pingSummary));
  L.push(summaryRow("  residual (rtt - availability)", residualSummary));
  L.push("");
  L.push(sub);
  L.push("[C] IDLE CONTROL — true postMessage round-trip cost");
  L.push("    PROCESS posted from an idle main thread, 150ms apart, no keystroke, no React work.");
  L.push(sub);
  L.push(SUMMARY_HEADER);
  L.push(summaryRow("  ALL idle probes", idleSummary));
  for (const [name, s] of Object.entries(idleByLen)) {
    L.push(summaryRow(`    ${name} chars`, s));
  }
  L.push("");
  L.push(sub);
  L.push("[D] DISTRIBUTION of [A] (1ms bins)");
  L.push(sub);
  L.push(...histogramLines(hist));
  L.push("");
  L.push(`  antimode at ${split.antimodeMs}ms splits the sample:`);
  L.push(SUMMARY_HEADER);
  L.push(summaryRow(`  fast mode  (<${split.antimodeMs}ms, ${split.fastPct.toFixed(1)}%)`, split.fastMode));
  L.push(summaryRow(`  slow mode  (>=${split.antimodeMs}ms, ${split.slowPct.toFixed(1)}%)`, split.slowMode));
  L.push(`  slow-mode proportion 95% Wilson CI: [${split.slowPctCI.lo.toFixed(1)}%, ${split.slowPctCI.hi.toFixed(1)}%]`);
  L.push("");
  L.push("  quantile grid (ms):");
  L.push(
    "    " +
      Object.entries(quantileGrid(rtt))
        .map(([k, v]) => `${k}=${fmt(v)}`)
        .join("  "),
  );
  L.push("");
  L.push(sub);
  L.push("[E] KEYSTROKE-PATH LATENCY BY PAYLOAD LENGTH, STRATIFIED BY CADENCE");
  L.push("    Pooling across cadences would confound length with cadence — only the free-text");
  L.push("    field produces long payloads, and cadence dominates this dataset.");
  L.push(sub);
  for (const tierName of ["fast", "rapid", "mod"] as const) {
    const inner = byLenByTier[tierName];
    if (!inner || Object.keys(inner).length === 0) continue;
    L.push(`  ${tierName} tier:`);
    L.push(SUMMARY_HEADER);
    for (const [name, s] of Object.entries(inner)) {
      L.push(summaryRow(`    ${name}`, s));
    }
    L.push("");
  }
  L.push(sub);
  L.push("[F] END-TO-END (ms) — keystroke -> visible mask layer updated");
  L.push(sub);
  L.push(SUMMARY_HEADER);
  L.push(summaryRow(`  -> DOM commit (n=${withDom.length})`, domSummary));
  L.push(summaryRow(`  -> frame ready (n=${withFrame.length})`, frameSummary));
  L.push(
    `  ${counters.domCoalesced} keystrokes were coalesced by React into a later render and never`,
  );
  L.push(
    `  independently committed; they are excluded from the DOM-commit row rather than being`,
  );
  L.push(`  credited with a subsequent keystroke's commit time. Real DOM commits: ${counters.domCommits}.`);
  L.push("");
  L.push(sub);
  L.push("[G] ACHIEVED TYPING CADENCE (ms between keystrokes, measured in-page)");
  L.push(sub);
  L.push(CADENCE_HEADER);
  for (const phase of PHASES) {
    L.push(cadenceRow(`  ${phase.label} (requested ${phase.delayMs}ms)`, cadence[phase.label]));
  }
  L.push("");
  L.push(sub);
  L.push("[H] THRESHOLD CHECKS (keystroke-path latency)");
  L.push(sub);
  L.push(
    `over 100ms : ${overall.over100ms} / ${overall.n}` +
      (overall.over100ms === 0
        ? `   (rate not proven zero; 95% upper bound ${(over100Bound * 100).toFixed(2)}%)`
        : ""),
  );
  L.push(
    `over  50ms : ${overall.over50ms} / ${overall.n}` +
      (overall.over50ms === 0
        ? `   (95% upper bound ${(over50Bound * 100).toFixed(2)}%)`
        : ""),
  );
  const frameCI = wilson(overall.atOrOverFrame, overall.n);
  L.push(
    `>= 1 frame (${fmt(framePeriodMs, 2)}ms) : ${overall.atOrOverFrame} / ${overall.n} ` +
      `= ${overall.atOrOverFramePct.toFixed(1)}%  (95% Wilson CI [${frameCI.lo.toFixed(1)}%, ${frameCI.hi.toFixed(1)}%])`,
  );
  L.push(`maximum observed : ${fmt(overall.max)} ms`);
  L.push(
    `note: p99.9 is not reported — it requires n>=1000; at n=${overall.n} it would return the max.`,
  );
  L.push("");
  L.push("slowest 10 keystrokes:");
  for (const s of [...measured].sort((a, b) => b.rtt - a.rtt).slice(0, 10)) {
    L.push(
      `  ${fmt(s.rtt).padStart(7)} ms   label=${s.label.padEnd(12)} ` +
        `payloadLen=${String(s.textLen).padStart(4)}  worker=${s.worker}  ` +
        `availability=${s.pingDelay === null ? "n/a" : fmt(s.pingDelay)}ms`,
    );
  }
  L.push("");
  L.push(`raw samples written to: ${outFile}`);
  L.push(rule);

  const report = L.join("\n");
  console.log(report);
  fs.writeFileSync(path.join(outDir, `${stem}.txt`), report, "utf8");
  await testInfo.attach(`latency-report-${stem}`, {
    body: report,
    contentType: "text/plain",
  });
});
