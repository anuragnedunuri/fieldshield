import { defineConfig, devices } from "@playwright/test";

/**
 * Config for the CSP worker-blocking test.
 *
 * Serves a production build of both the demo app and the CSP harness from
 * `dist-csp/` on its own port, so it cannot collide with the functional suite
 * (5173) or the latency benchmark (4173).
 *
 * The CSP header itself is NOT set here — it is injected per-test via
 * `page.route()`, so the same server can serve a no-CSP control run and a
 * `worker-src 'none'` run in the same session. That keeps the two conditions
 * byte-identical apart from the single header under test.
 */
const PORT = 4174;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /csp-worker-blocked\.spec\.ts/,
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

  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],

  webServer: {
    command: `npx vite build --config vite.csp.config.ts && npx vite preview --outDir dist-csp --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/csp-harness.html`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
