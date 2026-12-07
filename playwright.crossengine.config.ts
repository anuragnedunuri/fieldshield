import { defineConfig, devices } from "@playwright/test";

/**
 * Cross-engine comparative latency session.
 *
 * Runs `e2e/worker-latency.crossengine.spec.ts` under Chromium, Firefox and
 * WebKit in ONE session against ONE build on ONE host, so the three engines are
 * directly comparable. The spec is a copy of `worker-latency.bench.spec.ts`
 * whose only differences are engine-suffixed output naming and an added
 * per-engine `performance.now()` clock-resolution probe; the phase plan, cadence
 * tiers, keystroke counts, idle-probe sweep, series definitions and statistics
 * are unchanged. `diff` between the two specs is the proof.
 *
 * Deliberately mirrors `playwright.bench.config.ts`:
 *   - production build via `vite build --outDir dist-bench`, served by preview
 *   - retries: 0, because a retried benchmark reports the luckiest attempt
 *   - workers: 1 and fullyParallel: false, so engines never contend
 *   - no tracing, video or screenshots, which would instrument the thing being
 *     measured
 *
 * Reuses `dist-bench/` rather than a new output directory: it is the same
 * production build the committed Chromium baseline used, and it is already
 * gitignored. A distinct port keeps this session from colliding with the
 * single-engine bench config if both are ever run together.
 *
 * Output lands in `bench-results/crossengine-worker-latency-<engine>-*`, which
 * cannot collide with the committed `worker-latency-*` artifacts.
 *
 * Usage:
 *   npx playwright test --config=playwright.crossengine.config.ts
 *   npx playwright test --config=playwright.crossengine.config.ts --project=firefox
 */
const PORT = 4183;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /worker-latency\.crossengine\.spec\.ts/,

  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],

  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "off",
    video: "off",
    screenshot: "off",
  },

  // Standard device descriptors, matching the baseline config's use of
  // devices["Desktop Chrome"]. All three descriptors carry the same 1280x720
  // viewport; they differ in user-agent and device scale factor, which are
  // properties of the engine rather than choices made here.
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],

  webServer: {
    command: `npx vite build --outDir dist-bench && npx vite preview --outDir dist-bench --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
