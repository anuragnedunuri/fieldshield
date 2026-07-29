# Measurement results

Raw output from the Playwright measurement harnesses in [`../e2e/`](../e2e/). Every
file here is generated; nothing is hand-edited. Re-running the commands below
overwrites this directory.

All values were produced on a **production Vite build** served by `vite preview`,
driven by **Chromium 145.0.7632.6** (the build bundled with Playwright 1.58.2),
**headless** unless a filename says `headed`. Headlessness is read from the
resolved Playwright config rather than sniffed from the user agent, because
Chromium's modern headless mode reports an ordinary UA string with no `Headless`
token.

Host: Intel Core Ultra 7 155H, 22 logical cores, 31.5 GB RAM, Windows 11
(10.0.26200), Node v24.18.0. The machine was under **normal desktop load**, not
quiesced; each run records its own average whole-machine CPU utilisation in the
manifest, which sat around 9 to 12 percent.

## What is measured

### 1. Per-keystroke Worker latency

The headline question is how long a keystroke waits on the Worker. A single
number would be misleading, so three series are recorded separately.

| series | definition |
| --- | --- |
| `rtt` | `postMessage` to UPDATE handler entry. What the user actually waits. **Includes main-thread event-loop delay, so it is not pure IPC cost.** |
| `pingDelay` | delivery delay of a zero-work `MessagePort` message posted at the same instant. Main-thread availability, measured with no remote work in it. The control. |
| `idleRtt` | `PROCESS` posted directly to the Worker from an idle main thread, 150 ms apart, with no keystroke and no concurrent React work. **The only series that isolates IPC plus regex scan.** |

The distinction matters. `rtt` is dominated by main-thread scheduling and
quantises to the display refresh period; the Worker itself is sub-millisecond.
Reporting `rtt` as "postMessage round-trip latency" would overstate the IPC cost
by roughly two orders of magnitude. See `AGGREGATE.txt` for all three.

Typing is driven at three cadences through real CDP key events, not `fill()`.
Playwright's `delay` option is a lower bound, so the achieved inter-keystroke
interval is measured in-page from consecutive send timestamps and reported
per phase.

### 2. Behaviour when the Worker is blocked

`csp-worker-blocked-report.txt` records what happens under a
`Content-Security-Policy: worker-src 'none'` header, applied as a **real HTTP
response header** via request interception rather than a `<meta>` tag, so it is
enforced as a production deployment would enforce it. A no-CSP control run
executes identical steps against identical bytes, so any difference is
attributable to the single header.

### 3. Overlay rendering behaviour

`css-containment-report.txt`, `overlay-masking-lag-report.txt`,
`undo-behavior-report.txt`, and `double-placeholder-report.txt` cover overlay
update lag, what the mask-layer DOM node contains during entry, native undo, and
duplicate placeholder rendering.

## Files

| file | contents |
| --- | --- |
| `AGGREGATE.txt` | cross-trial summary. **Start here.** Per-run and pooled statistics for every condition. |
| `worker-latency-prod-headless-r{0,1,2}.json` | three independent trials, primary condition. Manifest plus every raw sample. |
| `worker-latency-prod-headed-r0.json` | headed run. The display refresh rate differs, which changes the tail. |
| `worker-latency-dev-headless-r0.json` | Vite dev server build, for contrast with production. |
| `worker-latency-*.txt` | human-readable report for the corresponding JSON. |
| `csp-worker-blocked-report.txt` | full console capture under `worker-src 'none'`, plus the no-CSP control. |
| `csp-harness-capture.json` | machine-readable form of the same run. |
| `overlay-masking-lag-frames.json` | per-animation-frame samples of the mask layer and input during entry. |
| `placeholder-*.png` | field rendering with and without the native placeholder suppressed. |

Each `worker-latency-*.json` contains a `manifest` block recording browser
version, headlessness, build mode, host, measured frame period, clock
resolution, and the method definitions above. The `samples` array holds one
entry per keystroke. **Sample entries record payload length only, never the
typed text.**

## Reading the numbers

Three things will otherwise trip up a reader:

**The distribution is not unimodal.** Mean and standard deviation are reported
but are not the headline statistics; a mean that falls in the sparse region
between two modes describes neither. Use the median, the IQR, and the histogram.

**Percentiles use nearest-rank with no interpolation**, so every reported
percentile is an observed measurement. A consequence: for any series with fewer
than 100 samples, the 99th percentile is arithmetically the maximum and carries
no independent information. Those rows are marked with `=` in the p99 column.

**The clock is quantised to 0.1 ms.** Chromium clamps `performance.now()` to
100 microseconds outside a cross-origin-isolated context, so all values lie on a
0.1 ms grid and threshold comparisons are made on that grid rather than on raw
floats.

Zero counts are reported with a rule-of-three upper bound. Observing zero events
in n trials does not establish a zero rate; it bounds it at 3/n at 95 percent
confidence.

## Provenance

These runs were captured on the pre-rename build, when the library's exported
identifiers were spelled `FieldSecure*` rather than `FieldShield*`. That rename
was purely cosmetic: per `CHANGELOG.md`, the Worker isolation, DOM scrambling,
`MessageChannel` retrieval, clipboard interception, and pattern detection were
unchanged, so the measured behaviour is the behaviour of the code in this
repository.

Report titles have been corrected to match the naming the committed specs now
emit. No measured value has been altered. One captured observation in
`overlay-masking-lag-frames.json` still contains the old spelling, in the
`bodyTextIncludesPrefix` field, because that field records the harness page's
actual `document.body.innerText` at measurement time. It is data, not a label,
and editing it would misrepresent what was observed.

Re-running the committed specs today reproduces the same findings with slightly
different digits, within the run-to-run variance these files already document.
For the primary condition, a three-trial re-run gave median 2.3 ms, p95 14.9 ms,
p99 16.3 ms, max 17.7 ms, against the 2.7 / 15.0 / 16.6 / 18.3 recorded here,
and an idle control of 0.3 ms against 0.2 ms. The conclusions are unaffected:
the Worker round trip remains sub-millisecond, the keystroke-path tail remains
bounded by the frame period, and no keystroke exceeded 100 ms in either set.

Headed runs are sensitive to window focus and compositing on a machine also
being used for other work. A separate headed attempt on a busy host produced
main-thread stalls of 129 ms and above, visible as a descending ladder of
consecutive samples with `pingDelay` tracking `rtt`, which is a message queue
draining rather than per-keystroke cost. The headed run committed here is clean;
if you reproduce it, check `runWallClockSec` in the manifest against roughly
85 seconds, and check the measured frame period, before trusting the tail.

## Reproducing

From the repository root, with dependencies installed and
`npx playwright install chromium` completed:

```bash
# Per-keystroke Worker latency, production build, headless. Three trials.
npx playwright test --config=playwright.bench.config.ts --repeat-each=3

# Same, headed. Note the refresh rate is that of the attached display.
npx playwright test --config=playwright.bench.config.ts --headed

# Same, against the Vite dev server build.
BENCH_BUILD=dev npx playwright test --config=playwright.bench.config.ts

# Worker blocked by CSP, plus the no-CSP control.
npx playwright test --config=playwright.csp.config.ts

# Overlay rendering: containment, masking lag, undo, duplicate placeholder.
npx playwright test --config=playwright.containment.config.ts

# Cross-trial aggregate over everything in this directory.
node e2e/bench/aggregate.mjs
```

Each config builds to its own output directory (`dist-bench/`, `dist-csp/`),
both gitignored, so the published library build in `dist/` is never touched.
The configs use separate ports (4173, 4174, 4177) and can be run independently.

Absolute numbers will not reproduce exactly on different hardware. The tail in
particular is bounded by the display refresh period, which each run measures
directly from animation-frame deltas and records in the manifest, so compare
against that rather than assuming 60 Hz.

## Test data

All values typed by the harnesses are synthetic and hard-coded in the specs:
`123-45-6789`, `04/17/1962`, `555-0142`, `jdoe@example.com`,
`Hydrochlorothiazide 25mg PO QD`, and short invented clinical sentences. They
are shaped to trigger the library's built-in detection patterns. **No real
personal data, credentials, or client information is present in this directory.**
