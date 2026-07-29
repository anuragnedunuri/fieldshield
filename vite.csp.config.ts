import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";

/**
 * Build config for the CSP e2e test.
 *
 * Separate from `vite.config.ts` so the project's own build is untouched, and
 * emits to `dist-csp/` so neither the published library build in `dist/` nor the
 * latency benchmark's `dist-bench/` is clobbered.
 *
 * Builds TWO entries:
 *   index.html        — the real demo app, exactly as shipped
 *   csp-harness.html  — a minimal fixture exposing collectSecureValues on window
 *
 * A PRODUCTION build is used deliberately. The claim under test concerns shipped
 * behaviour, and the production bundle is the one verified to load its Worker via
 * `new Blob` -> `createObjectURL` -> `new Worker` — which is what a `worker-src`
 * directive acts on. A dev-server build could plausibly load the worker by a
 * different mechanism and would not test the same thing.
 */
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist-csp",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        harness: resolve(__dirname, "csp-harness.html"),
      },
    },
  },
});
