import type { BenchApi } from "./instrument";

declare global {
  interface Window {
    /** Installed by `installInstrumentation()` via `page.addInitScript()`. */
    __fsBench: BenchApi;
  }
}

export {};
