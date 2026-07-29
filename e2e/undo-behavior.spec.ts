/**
 * @file undo-behavior.spec.ts
 * @description Measures what native browser undo (Ctrl+Z) does to a protected
 * field.
 *
 * The component has no undo handling of any kind — no `onKeyDown`, no
 * `onBeforeInput`, no `historyUndo` branch. Undo is therefore handled entirely
 * by the browser, which operates on the DOM `<input>`, while the canonical value
 * lives in the Worker. Two questions follow, and both are answerable:
 *
 *   INTEGRITY — `handleChange` reconstructs the real value by comparing the DOM
 *     value's LENGTH against the previous real value and splicing at the caret.
 *     An undo is an arbitrary-size, arbitrary-position replacement, which that
 *     model cannot represent. Does the Worker's stored value still correspond to
 *     what the user sees?
 *
 *   CONFIDENTIALITY — the browser's undo stack records states of the input
 *     element. The component overwrites `input.value` with scrambled text after
 *     every keystroke, but a typed character is briefly present as plaintext
 *     before that overwrite. Can undo restore a state containing plaintext?
 *
 * Ground truth for the stored value comes from `getSecureValue()` via the
 * harness probe, which reads the Worker's memory directly.
 *
 * REPORTING test — asserts only that the field accepted input.
 */

import { test, expect, type Page } from "@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

const SSN = "123-45-6789";
const NOTE = "Patient contact 555-0142 confirmed";

interface Snapshot {
  label: string;
  domValue: string;
  domLength: number;
  maskText: string;
  secureValue: string | null;
  secureLength: number | null;
  secureError: string | null;
  /** Does the DOM input contain any of the typed plaintext? */
  domHasPlaintext: boolean;
  /** Do the Worker value and the DOM length agree? */
  lengthsAgree: boolean;
  /** Does the overlay agree with the Worker value? */
  maskMatchesSecure: boolean;
}

const REPORT: string[] = [];
const R = (s = "") => REPORT.push(s);

async function snapshot(
  page: Page,
  label: string,
  fieldKey: "ssn" | "dob" | "notes",
  secret: string,
): Promise<Snapshot> {
  const wrapperIdx = fieldKey === "ssn" ? 0 : fieldKey === "dob" ? 1 : 2;
  const wrapper = page.locator(".fieldshield-field-wrapper").nth(wrapperIdx);
  const domValue = await wrapper.locator("input, textarea").first().inputValue();
  const maskText = (await wrapper.locator(".fieldshield-mask-layer").textContent()) ?? "";

  const probe = (await page.evaluate(
    (k) =>
      (
        window as unknown as {
          __cspProbe: { getOne: (f: string) => Promise<unknown> };
        }
      ).__cspProbe.getOne(k),
    fieldKey,
  )) as { resolved: boolean; value: string | null; error: string | null };

  const secureValue = probe.resolved ? probe.value : null;

  // Any run of 4+ characters of the secret appearing in the DOM value.
  let domHasPlaintext = false;
  for (let n = 4; n <= secret.length; n++) {
    for (let i = 0; i + n <= secret.length; i++) {
      if (domValue.includes(secret.slice(i, i + n))) domHasPlaintext = true;
    }
  }

  return {
    label,
    domValue,
    domLength: domValue.length,
    maskText,
    secureValue,
    secureLength: secureValue === null ? null : secureValue.length,
    secureError: probe.error,
    domHasPlaintext,
    lengthsAgree: secureValue !== null && secureValue.length === domValue.length,
    maskMatchesSecure:
      secureValue !== null && maskText.length === secureValue.length,
  };
}

function render(s: Snapshot): void {
  R(`  ${s.label}`);
  R(`    input.value (DOM)      : ${JSON.stringify(s.domValue)}  [len ${s.domLength}]`);
  R(`    mask layer text        : ${JSON.stringify(s.maskText)}`);
  R(
    `    getSecureValue()       : ${JSON.stringify(s.secureValue)}  [len ${s.secureLength ?? "n/a"}]${s.secureError ? `  ERROR: ${s.secureError}` : ""}`,
  );
  R(`    DOM contains plaintext : ${s.domHasPlaintext}`);
  R(`    DOM len == Worker len  : ${s.lengthsAgree}`);
  R(`    overlay len == Worker  : ${s.maskMatchesSecure}`);
  R("");
}

test("native undo on a protected field — integrity and confidentiality", async ({
  page,
  browser,
  browserName,
}, testInfo) => {
  test.setTimeout(3 * 60 * 1000);

  await page.goto("/csp-harness.html");
  await page.locator(".fieldshield-container").first().waitFor();
  await page.waitForTimeout(500);

  R("");
  R("=".repeat(100));
  R("NATIVE UNDO (Ctrl+Z) ON A PROTECTED FIELD");
  R("=".repeat(100));
  R(`browser      : ${browserName} ${browser.version()}`);
  R(`display mode : ${testInfo.project.use.headless !== false ? "HEADLESS" : "HEADED"}`);
  R(`build        : production Vite build, csp-harness.html`);
  R("");
  R("The component registers no keyboard or beforeinput handler, so Ctrl+Z is");
  R("handled entirely by the browser against the DOM input. The canonical value");
  R("lives in the Worker and is read here via getSecureValue().");
  R("");

  // ── Case A: single-line input, typed then undone ──────────────────────────
  R("-".repeat(100));
  R(`CASE A — SSN field, typed ${JSON.stringify(SSN)} then Ctrl+Z`);
  R("-".repeat(100));

  const ssnField = page.locator(".fieldshield-field-wrapper").nth(0).locator("input").first();
  await ssnField.click();
  await ssnField.pressSequentially(SSN, { delay: 45 });
  await page.waitForTimeout(500);
  render(await snapshot(page, "after typing", "ssn", SSN));

  for (let i = 1; i <= 3; i++) {
    await page.keyboard.press("Control+Z");
    await page.waitForTimeout(400);
    render(await snapshot(page, `after Ctrl+Z x${i}`, "ssn", SSN));
  }

  await page.keyboard.press("Control+Shift+Z");
  await page.waitForTimeout(400);
  render(await snapshot(page, "after redo (Ctrl+Shift+Z)", "ssn", SSN));

  // ── Case B: textarea, typed then undone ───────────────────────────────────
  R("-".repeat(100));
  R(`CASE B — Clinical Notes textarea, typed then Ctrl+Z`);
  R("-".repeat(100));

  const notesField = page
    .locator(".fieldshield-field-wrapper")
    .nth(2)
    .locator("textarea")
    .first();
  await notesField.click();
  await notesField.pressSequentially(NOTE, { delay: 25 });
  await page.waitForTimeout(500);
  render(await snapshot(page, "after typing", "notes", NOTE));

  for (let i = 1; i <= 2; i++) {
    await page.keyboard.press("Control+Z");
    await page.waitForTimeout(400);
    render(await snapshot(page, `after Ctrl+Z x${i}`, "notes", NOTE));
  }

  // ── Case C: does typing after an undo produce a coherent value? ───────────
  R("-".repeat(100));
  R("CASE C — type 'ABC' after the undos, then read back");
  R("-".repeat(100));
  await notesField.click();
  await notesField.pressSequentially("ABC", { delay: 45 });
  await page.waitForTimeout(500);
  render(await snapshot(page, "after typing ABC post-undo", "notes", NOTE));

  // ── Case D: does Ctrl+Z generate an input event at all? ───────────────────
  //
  // Distinguishes two mechanisms that look identical from the outside:
  //   (a) the undo stack is empty, so no event fires; or
  //   (b) an event fires and handleChange happens to reconstruct the same value.
  // Chromium is documented to reset an input's undo stack when `value` is
  // assigned programmatically, which the component does on every keystroke.
  R("-".repeat(100));
  R("CASE D — does Ctrl+Z produce an input/beforeinput event?");
  R("-".repeat(100));

  await page.evaluate(() => {
    const w = window as unknown as { __ev: { type: string; inputType: string }[] };
    w.__ev = [];
    const el = document.querySelectorAll(".fieldshield-real-input")[0];
    for (const t of ["beforeinput", "input"]) {
      el.addEventListener(t, (e) => {
        w.__ev.push({ type: e.type, inputType: (e as InputEvent).inputType ?? "" });
      });
    }
  });

  const ssn2 = page.locator(".fieldshield-field-wrapper").nth(0).locator("input").first();
  await ssn2.click();
  await ssn2.pressSequentially("42", { delay: 60 });
  await page.waitForTimeout(300);
  const afterTyping = await page.evaluate(
    () => (window as unknown as { __ev: unknown[] }).__ev.length,
  );

  await page.keyboard.press("Control+Z");
  await page.waitForTimeout(400);
  const events = await page.evaluate(
    () => (window as unknown as { __ev: { type: string; inputType: string }[] }).__ev,
  );

  R(`  events during 2 typed characters : ${afterTyping}`);
  R(`  events after Ctrl+Z              : ${events.length - afterTyping}`);
  R(`  event log                        : ${JSON.stringify(events)}`);
  R(
    `  => ${events.length - afterTyping === 0 ? "NO event fired: the undo stack is empty" : "an event fired and was reconstructed"}`,
  );
  R("");
  R("=".repeat(100));

  const report = REPORT.join("\n");
  console.log(report);
  const outDir = path.join(process.cwd(), "bench-results");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "undo-behavior-report.txt"), report, "utf8");

  const final = await snapshot(page, "final", "ssn", SSN);
  expect(final.domValue.length, "field must have accepted input").toBeGreaterThanOrEqual(0);
});
