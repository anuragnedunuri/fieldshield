import { defineConfig, devices } from "@playwright/test";

/**
 * Cross-engine CSP worker-blocking session.
 *
 * Runs `e2e/csp-worker-blocked.crossengine.spec.ts` under Chromium, Firefox and
 * WebKit. The spec is a copy of `csp-worker-blocked.spec.ts` whose only
 * differences are engine-suffixed output naming and exposing `browserName` in
 * the two tests that write artifacts. The policy, the injection mechanism (a
 * real `Content-Security-Policy` response header applied via route
 * interception, not a <meta> tag), the no-CSP control, and every observation
 * are unchanged.
 *
 * The Chromium result is a silent failure: `new Worker()` does not throw, the
 * violation arrives asynchronously as an error event, the documented `a11yMode`
 * fallback never activates, and `collectSecureValues` resolves to empty strings.
 * Whether Firefox and WebKit behave the same way is the question this session
 * exists to answer, so the spec asserts nothing about the CSP conditions and
 * only reports.
 *
 * Reuses `dist-csp/`, already gitignored, on a distinct port so it cannot
 * collide with `playwright.csp.config.ts`.
 *
 * Output lands in `bench-results/crossengine-csp-*-<engine>.*`, which cannot
 * collide with the committed `csp-worker-blocked-report.txt` or
 * `csp-harness-capture.json`.
 *
 * Usage:
 *   npx playwright test --config=playwright.crossengine-csp.config.ts
 */
const PORT = 4184;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /csp-worker-blocked\.crossengine\.spec\.ts/,

  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],

  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "off",
    video: "off",
    screenshot: "off",
    // No clipboard permissions are requested. Playwright rejects
    // clipboard-read / clipboard-write on Firefox and WebKit, and this spec
    // does not exercise the clipboard, so omitting them keeps the three
    // engines on an identical context configuration.
  },

  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],

  webServer: {
    command: `npx vite build --config vite.csp.config.ts && npx vite preview --outDir dist-csp --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/csp-harness.html`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
