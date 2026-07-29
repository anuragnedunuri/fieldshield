import { defineConfig, devices } from "@playwright/test";

/**
 * Dedicated config for the Worker latency benchmark.
 *
 * Kept separate from `playwright.config.ts` because the benchmark needs
 * different guarantees from the functional suite:
 *
 *   - It must run against a PRODUCTION build by default. The functional suite
 *     runs on the Vite dev server, where React is the development build and
 *     `<StrictMode>` double-mounts every effect — which constructs two Workers
 *     per field and adds development-only bookkeeping to every render. Latency
 *     measured there does not describe shipped behaviour.
 *   - No retries. A retried benchmark silently reports the luckiest run.
 *   - No trace capture. Tracing instruments the very thing being measured.
 *
 * The production build is emitted to `dist-bench/` rather than `dist/`, because
 * `dist/` holds the published library build (`fieldshield.js`, type
 * declarations) and Vite would empty it.
 *
 * Usage:
 *   npx playwright test --config=playwright.bench.config.ts
 *   BENCH_BUILD=dev npx playwright test --config=playwright.bench.config.ts
 *   npx playwright test --config=playwright.bench.config.ts --headed
 *   npx playwright test --config=playwright.bench.config.ts --repeat-each=3
 */

const isDev = process.env.BENCH_BUILD === "dev";

const DEV_PORT = 5173;
const PREVIEW_PORT = 4173;
const port = isDev ? DEV_PORT : PREVIEW_PORT;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /worker-latency\.bench\.spec\.ts/,

  fullyParallel: false,
  workers: 1,
  // A benchmark must never be retried — a retry reports the luckiest attempt.
  retries: 0,
  reporter: [["list"]],

  use: {
    baseURL: `http://localhost:${port}`,
    // Tracing/video/screenshots all add main-thread and IPC work to the very
    // page whose main-thread latency is being measured.
    trace: "off",
    video: "off",
    screenshot: "off",
  },

  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],

  webServer: isDev
    ? {
        command: "npm run dev",
        url: `http://localhost:${DEV_PORT}`,
        reuseExistingServer: true,
        timeout: 60_000,
      }
    : {
        // `vite build` alone (not `npm run build`) — the latter runs `tsc -b`
        // first, which is unnecessary here and slows every invocation.
        command: `npx vite build --outDir dist-bench && npx vite preview --outDir dist-bench --port ${PREVIEW_PORT} --strictPort`,
        url: `http://localhost:${PREVIEW_PORT}`,
        reuseExistingServer: false,
        timeout: 180_000,
      },
});
