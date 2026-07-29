/**
 * @file css-containment.spec.ts
 * @description Empirical test of F1 — the claim that CSS containment on an
 * ancestor disrupts FieldShield's transparent-overlay positioning and produces
 * "a brief character persistence window in the overlay before clearing".
 *
 * Two things are measured under each containment value, against a no-containment
 * control on identical bytes:
 *
 *   1. GEOMETRY — do `.fieldshield-mask-layer` and the real input still occupy
 *      the same box? A disrupted containing block would show up as a non-zero
 *      delta between their bounding rects.
 *
 *   2. PERSISTENCE — after a keystroke changes `input.value`, how long does the
 *      mask layer keep displaying the previous text? Sampled every animation
 *      frame, so the "brief window" is measured in frames and milliseconds
 *      rather than judged by eye.
 *
 * `contain` is applied to `#root`, a genuine ancestor of the component, via an
 * injected stylesheet — the same way a host application would set it.
 *
 * This is a REPORTING test. It asserts only that the control behaves sanely;
 * every observation is printed so a non-reproduction is visible rather than
 * surfacing as a failed run.
 */

import { test, expect, type Page } from "@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

/** Values to sweep. `content` == `layout paint style`; `strict` adds `size`. */
const CONTAIN_VALUES = ["none", "layout", "paint", "style", "content", "strict"] as const;

/** Typed into the SSN field. Deliberately matches no built-in pattern, so the
 *  mask layer renders these literal characters and staleness is observable. */
const TYPED = "ABCDEF";

interface Geometry {
  maskRect: { x: number; y: number; w: number; h: number } | null;
  inputRect: { x: number; y: number; w: number; h: number } | null;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  maskVisible: boolean;
  maskZIndex: string;
  wrapperCreatesContainingBlock: boolean;
}

interface Sample {
  t: number;
  mask: string;
  dom: string;
}

interface PersistenceResult {
  samples: Sample[];
  domChangeAt: number | null;
  maskChangeAt: number | null;
  persistenceMs: number | null;
  persistenceFrames: number | null;
}

const REPORT: string[] = [];
const R = (s = "") => REPORT.push(s);

async function applyContainment(page: Page, value: string): Promise<void> {
  if (value === "none") return;
  await page.addStyleTag({ content: `#root { contain: ${value}; }` });
  // Let style/layout settle before measuring.
  await page.waitForTimeout(200);
}

async function measureGeometry(page: Page): Promise<Geometry> {
  return page.evaluate(() => {
    const wrapper = document.querySelector(".fieldshield-field-wrapper");
    const mask = wrapper?.querySelector(".fieldshield-mask-layer") as HTMLElement | null;
    const input = wrapper?.querySelector("input, textarea") as HTMLElement | null;
    const rect = (el: HTMLElement | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) };
    };
    const m = rect(mask);
    const i = rect(input);
    const cs = mask ? getComputedStyle(mask) : null;
    const wrapperCs = wrapper ? getComputedStyle(wrapper as HTMLElement) : null;
    return {
      maskRect: m,
      inputRect: i,
      dx: m && i ? +(m.x - i.x).toFixed(2) : NaN,
      dy: m && i ? +(m.y - i.y).toFixed(2) : NaN,
      dw: m && i ? +(m.w - i.w).toFixed(2) : NaN,
      dh: m && i ? +(m.h - i.h).toFixed(2) : NaN,
      maskVisible: cs ? cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0" : false,
      maskZIndex: cs ? cs.zIndex : "n/a",
      // The wrapper is position:relative, so it should be the containing block
      // for the absolutely-positioned overlay regardless of ancestor containment.
      wrapperCreatesContainingBlock: wrapperCs ? wrapperCs.position !== "static" : false,
    };
  });
}

/**
 * Starts per-frame sampling of the mask layer and the real input, performs
 * `action`, then stops and returns the timeline.
 */
async function measurePersistence(
  page: Page,
  action: () => Promise<void>,
): Promise<PersistenceResult> {
  await page.evaluate(() => {
    const w = window as unknown as { __s: Sample[]; __on: boolean };
    const wrapper = document.querySelector(".fieldshield-field-wrapper")!;
    const mask = wrapper.querySelector(".fieldshield-mask-layer") as HTMLElement;
    const input = wrapper.querySelector("input, textarea") as HTMLInputElement;
    w.__s = [];
    w.__on = true;
    const tick = () => {
      if (!w.__on) return;
      w.__s.push({
        t: performance.now(),
        mask: mask.textContent ?? "",
        dom: input.value,
      });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  await action();
  await page.waitForTimeout(700);

  const samples: Sample[] = await page.evaluate(() => {
    const w = window as unknown as { __s: Sample[]; __on: boolean };
    w.__on = false;
    return w.__s;
  });

  if (samples.length === 0) {
    return { samples, domChangeAt: null, maskChangeAt: null, persistenceMs: null, persistenceFrames: null };
  }

  const first = samples[0];
  const domIdx = samples.findIndex((s) => s.dom !== first.dom);
  const maskIdx = samples.findIndex((s) => s.mask !== first.mask);

  return {
    samples,
    domChangeAt: domIdx >= 0 ? +(samples[domIdx].t - first.t).toFixed(1) : null,
    maskChangeAt: maskIdx >= 0 ? +(samples[maskIdx].t - first.t).toFixed(1) : null,
    persistenceMs:
      domIdx >= 0 && maskIdx >= 0 ? +(samples[maskIdx].t - samples[domIdx].t).toFixed(1) : null,
    persistenceFrames: domIdx >= 0 && maskIdx >= 0 ? maskIdx - domIdx : null,
  };
}

test("F1 — CSS containment on an ancestor vs overlay positioning and staleness", async ({
  page,
  browser,
  browserName,
}, testInfo) => {
  test.setTimeout(5 * 60 * 1000);

  R("");
  R("=".repeat(104));
  R("F1 INVESTIGATION — CSS containment on an ancestor of FieldShieldInput");
  R("=".repeat(104));
  R(`browser      : ${browserName} ${browser.version()}`);
  R(`display mode : ${testInfo.project.use.headless !== false ? "HEADLESS" : "HEADED"}`);
  R(`build        : production Vite build, csp-harness.html`);
  R(`method       : 'contain' applied to #root via injected stylesheet;`);
  R(`               overlay geometry and per-frame mask staleness measured`);
  R(`typed value  : ${JSON.stringify(TYPED)} (matches no built-in pattern, so the`);
  R(`               mask layer renders these literal characters)`);
  R("");

  const geoRows: string[] = [];
  const persistRows: string[] = [];

  for (const value of CONTAIN_VALUES) {
    await page.goto("/csp-harness.html");
    await page.locator(".fieldshield-container").first().waitFor();
    await page.waitForTimeout(400);

    await applyContainment(page, value);

    // Geometry first — it needs no interaction, so it is still captured even if
    // the containment value makes the field unclickable.
    const geo = await measureGeometry(page);
    const rootRect = await page.evaluate(() => {
      const r = document.getElementById("root")?.getBoundingClientRect();
      return r ? { w: +r.width.toFixed(1), h: +r.height.toFixed(1) } : null;
    });

    // `contain: size` (implied by `strict`) makes an element size itself as if
    // empty, collapsing #root to zero height. Everything below it stops being
    // hit-testable, so the click would retry until the test times out. Detect
    // and record that rather than hanging.
    const collapsed = !rootRect || rootRect.h < 1;

    let interactive = false;
    let maskTextAfterTyping: string | null = null;
    let maskTextAfterClear: string | null = null;
    let backspace: PersistenceResult = {
      samples: [], domChangeAt: null, maskChangeAt: null,
      persistenceMs: null, persistenceFrames: null,
    };
    let clearAll = backspace;

    if (!collapsed) {
      const field = page.locator(".fieldshield-field-wrapper").first().locator("input").first();
      try {
        await field.click({ timeout: 5000 });
        await field.pressSequentially(TYPED, { delay: 40 });
        await page.waitForTimeout(400);
        interactive = true;

        maskTextAfterTyping = await page
          .locator(".fieldshield-mask-layer")
          .first()
          .textContent();

        // Deletion is where "persistence before clearing" would show.
        backspace = await measurePersistence(page, async () => {
          await page.keyboard.press("Backspace");
        });

        // And a full clear.
        clearAll = await measurePersistence(page, async () => {
          await page.keyboard.press("Control+A");
          await page.keyboard.press("Delete");
        });

        maskTextAfterClear = await page
          .locator(".fieldshield-mask-layer")
          .first()
          .textContent();
      } catch (e) {
        interactive = false;
        R(`  [${value}] interaction failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
      }
    }

    geoRows.push(
      `  ${value.padEnd(9)} dx=${String(geo.dx).padStart(6)} dy=${String(geo.dy).padStart(6)} ` +
        `dw=${String(geo.dw).padStart(6)} dh=${String(geo.dh).padStart(6)}  ` +
        `vis=${String(geo.maskVisible).padEnd(5)} z=${geo.maskZIndex.padEnd(4)} ` +
        `wrapperIsCB=${String(geo.wrapperCreatesContainingBlock).padEnd(5)} ` +
        `#root=${(rootRect ? `${rootRect.w}x${rootRect.h}` : "n/a").padEnd(13)} ` +
        `collapsed=${String(collapsed).padEnd(5)} interactive=${interactive}`,
    );

    persistRows.push(
      `  ${value.padEnd(9)} ` +
        `backspace: dom@${String(backspace.domChangeAt).padStart(6)}ms mask@${String(backspace.maskChangeAt).padStart(6)}ms ` +
        `stale=${String(backspace.persistenceMs).padStart(6)}ms/${String(backspace.persistenceFrames).padStart(2)}f  |  ` +
        `clearAll: stale=${String(clearAll.persistenceMs).padStart(6)}ms/${String(clearAll.persistenceFrames).padStart(2)}f  ` +
        `maskAfterTyping=${JSON.stringify(maskTextAfterTyping)} maskAfterClear=${JSON.stringify(maskTextAfterClear)}`,
    );
  }

  R("-".repeat(104));
  R("GEOMETRY — mask layer rect minus real input rect (0,0,0,0 = perfectly aligned)");
  R("-".repeat(104));
  geoRows.forEach((r) => R(r));
  R("");
  R("-".repeat(104));
  R("STALENESS — frames/ms the mask layer kept showing old text after input.value changed");
  R("-".repeat(104));
  persistRows.forEach((r) => R(r));
  R("");
  R("=".repeat(104));

  const report = REPORT.join("\n");
  console.log(report);
  const outDir = path.join(process.cwd(), "bench-results");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "css-containment-report.txt"), report, "utf8");

  // Sanity only: the control must render an aligned, visible overlay. If this
  // fails the harness is broken and no containment conclusion is warranted.
  await page.goto("/csp-harness.html");
  await page.locator(".fieldshield-container").first().waitFor();
  const controlGeo = await measureGeometry(page);
  expect(Math.abs(controlGeo.dx), "control: overlay must align horizontally").toBeLessThan(1);
  expect(Math.abs(controlGeo.dy), "control: overlay must align vertically").toBeLessThan(1);
});
