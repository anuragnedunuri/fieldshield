/**
 * @file double-placeholder.spec.ts
 * @description Examines the double-placeholder rendering path.
 *
 * A FieldShieldInput emits the placeholder text TWICE into the DOM:
 *
 *   1. as the native `placeholder` attribute on the real <input>, and
 *   2. as `<span class="fieldshield-placeholder">` inside the mask overlay,
 *      rendered whenever the Worker's `masked` output is empty.
 *
 * The two occupy the same box. Only one is meant to be visible: the stylesheet
 * suppresses the native one with `.fieldshield-real-input::placeholder { color:
 * transparent }`. This test verifies that both sources exist, that they overlap,
 * that the suppression is what keeps them from rendering together, and what the
 * result looks like when the suppression is removed — which is the pre-fix
 * state.
 *
 * REPORTING test — asserts only that a placeholder-bearing field was found.
 */

import { test, expect } from "@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

const REPORT: string[] = [];
const R = (s = "") => REPORT.push(s);

test("double placeholder — both sources, overlap, and suppression", async ({
  page,
  browser,
  browserName,
}, testInfo) => {
  test.setTimeout(2 * 60 * 1000);

  // The demo app sets placeholder props; the bare harness does not.
  await page.goto("/");
  await page.locator(".fieldshield-container").first().waitFor();
  await page.waitForTimeout(500);

  R("");
  R("=".repeat(100));
  R("DOUBLE PLACEHOLDER RENDERING");
  R("=".repeat(100));
  R(`browser      : ${browserName} ${browser.version()}`);
  R(`display mode : ${testInfo.project.use.headless !== false ? "HEADLESS" : "HEADED"}`);
  R(`page         : demo app (index.html), production build`);
  R("");

  const probe = await page.evaluate(() => {
    // First standard-mode field that actually carries a placeholder.
    const wrappers = Array.from(
      document.querySelectorAll(".fieldshield-field-wrapper"),
    );
    for (const w of wrappers) {
      const input = w.querySelector("input, textarea") as HTMLInputElement | null;
      const span = w.querySelector(".fieldshield-placeholder") as HTMLElement | null;
      if (!input || !input.getAttribute("placeholder")) continue;

      const inputCs = getComputedStyle(input);
      const phCs = getComputedStyle(input, "::placeholder");
      const spanCs = span ? getComputedStyle(span) : null;
      const ir = input.getBoundingClientRect();
      const sr = span?.getBoundingClientRect();

      return {
        found: true,
        placeholderAttr: input.getAttribute("placeholder"),
        spanPresent: !!span,
        spanText: span?.textContent ?? null,
        nativePlaceholderColor: phCs.color,
        nativePlaceholderFont: phCs.fontFamily.split(",")[0],
        inputFont: inputCs.fontFamily.split(",")[0],
        spanColor: spanCs?.color ?? null,
        spanFont: spanCs?.fontFamily.split(",")[0] ?? null,
        inputRect: { x: +ir.x.toFixed(1), y: +ir.y.toFixed(1), w: +ir.width.toFixed(1), h: +ir.height.toFixed(1) },
        spanRect: sr ? { x: +sr.x.toFixed(1), y: +sr.y.toFixed(1), w: +sr.width.toFixed(1), h: +sr.height.toFixed(1) } : null,
      };
    }
    return { found: false };
  });

  if (!probe.found) {
    R("  no placeholder-bearing standard-mode field found");
  } else {
    R("-".repeat(100));
    R("BOTH PLACEHOLDER SOURCES PRESENT IN THE DOM");
    R("-".repeat(100));
    R(`  native placeholder attribute : ${JSON.stringify(probe.placeholderAttr)}`);
    R(`  overlay placeholder span     : ${probe.spanPresent} ${JSON.stringify(probe.spanText)}`);
    R("");
    R(`  native ::placeholder color   : ${probe.nativePlaceholderColor}`);
    R(`  native ::placeholder font    : ${probe.nativePlaceholderFont}`);
    R(`  overlay span color           : ${probe.spanColor}`);
    R(`  overlay span font            : ${probe.spanFont}`);
    R(`  real input font              : ${probe.inputFont}`);
    R("");
    R(`  input rect                   : ${JSON.stringify(probe.inputRect)}`);
    R(`  span  rect                   : ${JSON.stringify(probe.spanRect)}`);
    const overlap =
      probe.spanRect &&
      Math.abs(probe.spanRect.x - probe.inputRect.x) < 40 &&
      Math.abs(probe.spanRect.y - probe.inputRect.y) < 40;
    R(`  the two occupy the same area : ${overlap}`);
    R("");
    R(
      `  => native placeholder is ${probe.nativePlaceholderColor.includes("0)") ? "SUPPRESSED (transparent)" : "VISIBLE"}; ` +
        `the overlay span is the sole visible placeholder`,
    );
  }

  // Baseline screenshot of the first placeholder-bearing field.
  const outDir = path.join(process.cwd(), "bench-results");
  fs.mkdirSync(outDir, { recursive: true });
  const field = page.locator(".fieldshield-field-wrapper").first();
  await field.screenshot({ path: path.join(outDir, "placeholder-fixed.png") });

  // ── Remove the suppression: reproduces the pre-fix rendering ──────────────
  await page.addStyleTag({
    content: `.fieldshield-real-input::placeholder { color: rgba(0,0,0,0.55) !important; }`,
  });
  await page.waitForTimeout(300);
  await field.screenshot({ path: path.join(outDir, "placeholder-unsuppressed.png") });

  const after = await page.evaluate(() => {
    const input = document.querySelector(".fieldshield-real-input") as HTMLInputElement;
    return getComputedStyle(input, "::placeholder").color;
  });

  R("");
  R("-".repeat(100));
  R("WITH THE SUPPRESSION REMOVED (pre-fix state)");
  R("-".repeat(100));
  R(`  native ::placeholder color   : ${after}`);
  R(`  both placeholder renderings are now painted in the same box, one from the`);
  R(`  input element and one from the overlay span.`);
  R(`  screenshots: bench-results/placeholder-fixed.png, placeholder-unsuppressed.png`);
  R("=".repeat(100));

  const report = REPORT.join("\n");
  console.log(report);
  fs.writeFileSync(path.join(outDir, "double-placeholder-report.txt"), report, "utf8");

  expect(probe.found, "a placeholder-bearing field must exist on the demo page").toBe(true);
});
