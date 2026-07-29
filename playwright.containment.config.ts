import { defineConfig, devices } from "@playwright/test";

/**
 * Config for the CSS-containment (F1) investigation.
 *
 * Reuses the same production build as the CSP test but on its own port so the
 * two suites never collide.
 */
const PORT = 4177;

export default defineConfig({
  testDir: "./e2e",
  // These specs all investigate rendering / editing behaviour against the same
  // production build and harness page.
  testMatch: /(css-containment|overlay-masking-lag|undo-behavior|double-placeholder)\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "off",
    video: "off",
    screenshot: "off",
    // The masking-lag spec exercises the paste entry path.
    permissions: ["clipboard-read", "clipboard-write"],
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx vite build --config vite.csp.config.ts && npx vite preview --outDir dist-csp --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/csp-harness.html`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});

