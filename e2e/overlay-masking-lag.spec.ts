/**
 * @file overlay-masking-lag.spec.ts
 * @description Measures what the mask-layer DOM node contains while sensitive
 * data is being entered, and how long masking takes to apply once a pattern
 * completes.
 *
 * Motivation: the mask layer is a real DOM text node. It renders `masked`,
 * which is the Worker's output — the input text with *detected* spans replaced
 * by block characters. Until a pattern matches, `masked` is the literal typed
 * text. Anything that serialises the DOM (session recorder, extension,
 * screenshot-from-DOM tooling) therefore reads that node's contents, which is
 * a different exposure surface from `input.value`.
 *
 * Three quantities are recorded, sampled once per animation frame:
 *
 *   1. MASKING LAG — from the keystroke that completes the pattern to the frame
 *      where block characters first appear in the overlay.
 *   2. MAXIMUM PLAINTEXT PREFIX — the longest run of real, unmasked sensitive
 *      characters observed in the mask-layer DOM node at any sampled frame.
 *   3. FULL-VALUE EXPOSURE — whether the complete sensitive value ever appears
 *      unmasked in that node.
 *
 * Both entry paths are covered: character-by-character typing, and paste.
 *
 * REPORTING test — it asserts only that the field mounted and accepted input.
 */

import { test, expect, type Page } from "@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

const SSN = "123-45-6789";
const BLOCK = "█";

interface Frame {
  t: number;
  mask: string;
  dom: string;
  unsafe: boolean;
}

const REPORT: string[] = [];
const R = (s = "") => REPORT.push(s);

/** Longest prefix of `secret` present in `text`. */
function longestPrefix(text: string, secret: string): number {
  let best = 0;
  for (let n = 1; n <= secret.length; n++) {
    if (text.includes(secret.slice(0, n))) best = n;
  }
  return best;
}

async function startSampling(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __f: Frame[]; __on: boolean };
    const wrapper = document.querySelector(".fieldshield-field-wrapper")!;
    const mask = wrapper.querySelector(".fieldshield-mask-layer") as HTMLElement;
    const input = wrapper.querySelector("input, textarea") as HTMLInputElement;
    w.__f = [];
    w.__on = true;
    const tick = () => {
      if (!w.__on) return;
      w.__f.push({
        t: performance.now(),
        mask: mask.textContent ?? "",
        dom: input.value,
        unsafe: mask.classList.contains("fieldshield-mask-unsafe"),
      });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

async function stopSampling(page: Page): Promise<Frame[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __f: Frame[]; __on: boolean };
    w.__on = false;
    return w.__f;
  });
}

function analyse(frames: Frame[], label: string): void {
  if (frames.length === 0) {
    R(`  ${label}: no frames captured`);
    return;
  }
  const t0 = frames[0].t;
  const rel = (f: Frame) => +(f.t - t0).toFixed(1);

  // The keystroke that completed the value: first frame where the scrambled
  // DOM value reaches full length.
  const completeIdx = frames.findIndex((f) => f.dom.length >= SSN.length);
  // First frame where masking is visible in the overlay.
  const maskedIdx = frames.findIndex((f) => f.mask.includes(BLOCK));

  const maxPrefix = Math.max(...frames.map((f) => longestPrefix(f.mask, SSN)));
  const fullExposed = frames.some((f) => f.mask.includes(SSN));
  const framesWithPlaintext = frames.filter(
    (f) => longestPrefix(f.mask, SSN) >= 4 && !f.mask.includes(BLOCK),
  );

  R(`  ${label}`);
  R(
    `    value complete (DOM len ${SSN.length}) at : ${completeIdx >= 0 ? rel(frames[completeIdx]) + "ms" : "not observed"}`,
  );
  R(
    `    blocks first visible in overlay at  : ${maskedIdx >= 0 ? rel(frames[maskedIdx]) + "ms" : "not observed"}`,
  );
  R(
    `    MASKING LAG                        : ${
      completeIdx >= 0 && maskedIdx >= 0
        ? `${(frames[maskedIdx].t - frames[completeIdx].t).toFixed(1)}ms / ${maskedIdx - completeIdx} frame(s)`
        : "n/a"
    }`,
  );
  R(`    MAX PLAINTEXT PREFIX in mask node  : ${maxPrefix} of ${SSN.length} chars`);
  R(`    FULL value ever unmasked in node?  : ${fullExposed}`);
  R(
    `    frames showing >=4 plaintext chars : ${framesWithPlaintext.length} of ${frames.length}`,
  );
  if (framesWithPlaintext.length > 0) {
    const span =
      framesWithPlaintext[framesWithPlaintext.length - 1].t -
      framesWithPlaintext[0].t;
    R(`    duration plaintext was in the DOM  : ${span.toFixed(1)}ms`);
    R(
      `    longest such node content          : ${JSON.stringify(
        framesWithPlaintext.reduce(
          (a, f) => (f.mask.length > a.length ? f.mask : a),
          "",
        ),
      )}`,
    );
  }
  R("");
}

test("overlay masking lag and mask-layer DOM contents during entry", async ({
  page,
  browser,
  browserName,
}, testInfo) => {
  test.setTimeout(3 * 60 * 1000);

  await page.goto("/csp-harness.html");
  await page.locator(".fieldshield-container").first().waitFor();
  await page.waitForTimeout(400);

  R("");
  R("=".repeat(100));
  R("MASK-LAYER DOM EXPOSURE AND MASKING LAG");
  R("=".repeat(100));
  R(`browser      : ${browserName} ${browser.version()}`);
  R(`display mode : ${testInfo.project.use.headless !== false ? "HEADLESS" : "HEADED"}`);
  R(`build        : production Vite build, csp-harness.html`);
  R(`value        : ${JSON.stringify(SSN)} (matches the built-in SSN pattern)`);
  R(`sampling     : once per animation frame`);
  R("");
  R("The mask layer is a DOM text node. It renders the Worker's `masked` output,");
  R("which is the typed text with DETECTED spans replaced by block characters.");
  R("Before a pattern matches, that node holds the literal typed characters.");
  R("");
  R("-".repeat(100));

  const field = page
    .locator(".fieldshield-field-wrapper")
    .first()
    .locator("input")
    .first();

  // ── Case A: character-by-character typing ────────────────────────────────
  await field.click();
  await startSampling(page);
  await field.pressSequentially(SSN, { delay: 60 });
  await page.waitForTimeout(600);
  const typed = await stopSampling(page);
  analyse(typed, "CASE A — typed character by character (60ms cadence)");

  // ── Case B: paste ─────────────────────────────────────────────────────────
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Delete");
  await page.waitForTimeout(400);

  await page.evaluate((v) => navigator.clipboard.writeText(v), SSN);
  await field.click();
  await startSampling(page);
  await page.keyboard.press("Control+V");
  await page.waitForTimeout(800);
  const pasted = await stopSampling(page);
  analyse(pasted, "CASE B — pasted in one operation");

  // ── What a DOM scrape yields mid-entry ───────────────────────────────────
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Delete");
  await page.waitForTimeout(300);
  await field.click();
  // Stop one character short so no pattern has matched yet.
  await field.pressSequentially(SSN.slice(0, SSN.length - 1), { delay: 60 });
  await page.waitForTimeout(500);

  const scrape = await page.evaluate(() => {
    const wrapper = document.querySelector(".fieldshield-field-wrapper")!;
    const mask = wrapper.querySelector(".fieldshield-mask-layer") as HTMLElement;
    const input = wrapper.querySelector("input, textarea") as HTMLInputElement;
    return {
      inputValue: input.value,
      maskTextContent: mask.textContent ?? "",
      maskInnerHTML: mask.innerHTML,
      bodyTextIncludesPrefix: document.body.innerText,
    };
  });

  R("-".repeat(100));
  R("DOM SCRAPE, one character before the pattern completes");
  R("-".repeat(100));
  R(`  input.value                  : ${JSON.stringify(scrape.inputValue)}`);
  R(`  mask layer .textContent      : ${JSON.stringify(scrape.maskTextContent)}`);
  R(`  mask layer .innerHTML        : ${JSON.stringify(scrape.maskInnerHTML)}`);
  R(
    `  plaintext prefix recoverable : ${longestPrefix(scrape.maskTextContent, SSN)} of ${SSN.length} chars`,
  );
  R(
    `  appears in document.body.innerText : ${scrape.bodyTextIncludesPrefix.includes(SSN.slice(0, 10))}`,
  );
  R("=".repeat(100));

  const report = REPORT.join("\n");
  console.log(report);
  const outDir = path.join(process.cwd(), "bench-results");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "overlay-masking-lag-report.txt"),
    report,
    "utf8",
  );
  fs.writeFileSync(
    path.join(outDir, "overlay-masking-lag-frames.json"),
    JSON.stringify({ typed, pasted, scrape }, null, 2),
  );

  expect(scrape.inputValue.length, "field must have accepted input").toBeGreaterThan(0);
});
