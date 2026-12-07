/**
 * @file csp-worker-blocked.spec.ts
 * @description Empirically tests what happens to FieldShield when a Content
 * Security Policy blocks Worker creation.
 *
 * Two predicted consequences are under test. The test REPORTS what it observes
 * rather than asserting the predictions — if a prediction does not reproduce,
 * that must show up in the output, not as a failed run.
 *
 *   Consequence 1 — the a11yMode fallback writes the real value to the DOM.
 *     `handleA11yChange` (FieldShieldInput.tsx:733-737) assigns `e.target.value`
 *     directly. `type="password"` masks visually only, so `input.value` would
 *     hold plaintext — reinstating the DOM-scraping threat the library exists to
 *     prevent. Also predicted: `.fieldshield-mask-layer` is absent.
 *
 *   Consequence 2 — `getSecureValue()` resolves to "".
 *     With no worker, useFieldShield.ts:402-405 resolves the empty string
 *     immediately, so `collectSecureValues` yields "" for every field and treats
 *     it as a normal result, not an error (collectSecureValue.tsx:99).
 *
 * Method: the CSP is applied as a REAL HTTP response header via `page.route()`,
 * not a <meta> tag, so it is enforced exactly as a production deployment would
 * enforce it. A no-CSP CONTROL run executes the identical steps against the
 * identical bytes, so any difference is attributable to the single header.
 *
 * Run:
 *   npx playwright test --config=playwright.csp.config.ts
 */

import { test, expect, type Page } from "@playwright/test";
import * as fs from "node:fs";
import * as path from "node:path";

const CSP_POLICY = "worker-src 'none'";

/** Known PHI-shaped value typed into the field under test. */
const KNOWN_SSN = "123-45-6789";
const KNOWN_DOB = "04/17/1962";
const KNOWN_NOTES = "Patient reports chest pain. Contact 555-0142.";

// ─── Capture ─────────────────────────────────────────────────────────────────

interface ConsoleEntry {
  type: string;
  text: string;
  location: string;
}

interface Capture {
  console: ConsoleEntry[];
  pageErrors: string[];
  requestFailures: string[];
}

/**
 * Attaches listeners for every channel a developer could plausibly notice:
 * console messages (including the browser's own CSP violation reports),
 * uncaught page errors, and failed requests.
 */
function capture(page: Page): Capture {
  const cap: Capture = { console: [], pageErrors: [], requestFailures: [] };

  page.on("console", (msg) => {
    const loc = msg.location();
    cap.console.push({
      type: msg.type(),
      text: msg.text(),
      location: loc.url ? `${loc.url}:${loc.lineNumber}:${loc.columnNumber}` : "",
    });
  });
  page.on("pageerror", (err) => {
    cap.pageErrors.push(`${err.name}: ${err.message}`);
  });
  page.on("requestfailed", (req) => {
    cap.requestFailures.push(`${req.method()} ${req.url()} — ${req.failure()?.errorText ?? "?"}`);
  });

  return cap;
}

/**
 * In-page listeners for signals that never reach the Playwright console channel:
 * the `securitypolicyviolation` DOM event and unhandled promise rejections.
 * Registered before any application script runs.
 */
async function installPageProbes(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __cspViolations: unknown[];
      __unhandled: string[];
    };
    w.__cspViolations = [];
    w.__unhandled = [];

    document.addEventListener("securitypolicyviolation", (e) => {
      const ev = e as SecurityPolicyViolationEvent;
      w.__cspViolations.push({
        violatedDirective: ev.violatedDirective,
        effectiveDirective: ev.effectiveDirective,
        blockedURI: ev.blockedURI,
        originalPolicy: ev.originalPolicy,
        disposition: ev.disposition,
      });
    });

    window.addEventListener("unhandledrejection", (e) => {
      w.__unhandled.push(String((e as PromiseRejectionEvent).reason));
    });
  });
}

/**
 * Applies (or omits) the CSP header on HTML responses. Applied via route
 * interception so the control and CSP conditions serve identical bytes and
 * differ only by this one header.
 */
async function applyCsp(page: Page, policy: string | null): Promise<void> {
  await page.route("**/*", async (route) => {
    // ── WebKit-forced deviation ──────────────────────────────────────────────
    // WebKit surfaces the inlined Worker's `blob:` URL to the route handler;
    // Chromium and Firefox do not. `route.fetch()` supports only http/https and
    // throws `Protocol "blob:" not supported`, which aborts the run before any
    // measurement. Non-http schemes are therefore passed through untouched.
    //
    // This does not weaken the condition under test. The header is only ever
    // injected on HTML documents (see the isHtml guard below); every other
    // resource was already re-fulfilled byte-identically, so continuing it
    // unmodified is behaviourally equivalent on all three engines.
    if (!route.request().url().startsWith("http")) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const headers = { ...response.headers() };
    const isHtml = (headers["content-type"] ?? "").includes("text/html");
    if (policy && isHtml) headers["content-security-policy"] = policy;
    await route.fulfill({
      status: response.status(),
      headers,
      body: await response.body(),
    });
  });
}

// ─── Observation helpers ─────────────────────────────────────────────────────

interface FieldObservation {
  containerFound: boolean;
  maskLayerCount: number;
  inputCount: number;
  inputType: string | null;
  inputClass: string | null;
  /** The DOM `value` property of the field's input element. */
  domValue: string | null;
  /** Does the DOM value contain the exact plaintext that was typed? */
  domContainsPlaintext: boolean;
  /** Is the DOM value the scrambled form (all 'x', correct length)? */
  domIsScrambled: boolean;
}

async function observeField(
  page: Page,
  labelText: string,
  typed: string,
): Promise<FieldObservation> {
  const container = page
    .locator(".fieldshield-container")
    .filter({ hasText: labelText })
    .first();

  if ((await container.count()) === 0) {
    return {
      containerFound: false, maskLayerCount: 0, inputCount: 0, inputType: null,
      inputClass: null, domValue: null, domContainsPlaintext: false,
      domIsScrambled: false,
    };
  }

  const maskLayerCount = await container.locator(".fieldshield-mask-layer").count();
  const field = container.locator("input, textarea").first();
  const inputCount = await container.locator("input, textarea").count();
  const domValue = await field.inputValue();
  const inputType = await field.getAttribute("type");
  const inputClass = await field.getAttribute("class");

  return {
    containerFound: true,
    maskLayerCount,
    inputCount,
    inputType,
    inputClass,
    domValue,
    domContainsPlaintext: domValue.includes(typed),
    domIsScrambled:
      domValue.length === typed.length && /^[x\n]+$/.test(domValue),
  };
}

async function typeInto(page: Page, labelText: string, text: string): Promise<void> {
  const field = page
    .locator(".fieldshield-container")
    .filter({ hasText: labelText })
    .first()
    .locator("input, textarea")
    .first();
  await field.click();
  await field.pressSequentially(text, { delay: 12 });
  await page.waitForTimeout(300);
}

// ─── Report accumulation ─────────────────────────────────────────────────────

const REPORT: string[] = [];
const R = (s = "") => {
  REPORT.push(s);
};

function dumpCapture(cap: Capture, viol: unknown[], unhandled: string[]): void {
  R(`  console messages captured: ${cap.console.length}`);
  if (cap.console.length === 0) R("    (none)");
  cap.console.forEach((c, i) => {
    R(`    [${i}] ${c.type.toUpperCase()}: ${c.text}`);
    if (c.location) R(`         at ${c.location}`);
  });
  R(`  uncaught page errors: ${cap.pageErrors.length}`);
  cap.pageErrors.forEach((e) => R(`    ${e}`));
  R(`  unhandled promise rejections: ${unhandled.length}`);
  unhandled.forEach((e) => R(`    ${e}`));
  R(`  securitypolicyviolation events: ${viol.length}`);
  viol.forEach((v) => R(`    ${JSON.stringify(v)}`));
  R(`  failed requests: ${cap.requestFailures.length}`);
  cap.requestFailures.forEach((e) => R(`    ${e}`));
}

// ─── Tests ───────────────────────────────────────────────────────────────────

test.describe.configure({ mode: "serial" });

test("CONTROL — harness with NO CSP", async ({ page, browser, browserName }, testInfo) => {
  test.setTimeout(120_000);

  R("");
  R("=".repeat(100));
  R("ENVIRONMENT");
  R("=".repeat(100));
  R(`browser        : ${browserName} ${browser.version()}`);
  R(`display mode   : ${testInfo.project.use.headless !== false ? "HEADLESS" : "HEADED"} (from resolved Playwright config)`);
  R(`base url       : ${testInfo.project.use.baseURL}`);
  R(`build          : production Vite build (vite.csp.config.ts) served by vite preview`);
  R(`CSP applied as : real HTTP response header via page.route(), not a <meta> tag`);
  R("");
  R("=".repeat(100));
  R("CONDITION A — CONTROL, no CSP header");
  R("=".repeat(100));

  const cap = capture(page);
  await installPageProbes(page);
  await applyCsp(page, null);
  await page.goto("/csp-harness.html");
  await page.locator(".fieldshield-container").first().waitFor();
  await page.waitForTimeout(500);

  await typeInto(page, "SSN", KNOWN_SSN);
  await typeInto(page, "Date of Birth", KNOWN_DOB);
  await typeInto(page, "Clinical Notes", KNOWN_NOTES);

  const obs = await observeField(page, "SSN", KNOWN_SSN);
  const probe = await page.evaluate(() =>
    (window as unknown as { __cspProbe: { submit: () => Promise<unknown> } }).__cspProbe.submit(),
  );
  const viol = await page.evaluate(() => (window as unknown as { __cspViolations: unknown[] }).__cspViolations);
  const unhandled = await page.evaluate(() => (window as unknown as { __unhandled: string[] }).__unhandled);

  R("");
  R("  -- Consequence 1 probe: DOM state of the SSN field --");
  R(`  typed value           : ${JSON.stringify(KNOWN_SSN)}`);
  R(`  input.value (DOM)     : ${JSON.stringify(obs.domValue)}`);
  R(`  contains plaintext?   : ${obs.domContainsPlaintext}`);
  R(`  is scrambled ('x')?   : ${obs.domIsScrambled}`);
  R(`  input type attribute  : ${obs.inputType}`);
  R(`  input class           : ${obs.inputClass}`);
  R(`  .fieldshield-mask-layer present: ${obs.maskLayerCount > 0} (count=${obs.maskLayerCount})`);
  R("");
  R("  -- Consequence 2 probe: documented submit path --");
  R(`  collectSecureValues() : ${JSON.stringify(probe)}`);
  R("");
  dumpCapture(cap, viol, unhandled);

  // The control must show the protection working, otherwise the CSP run proves nothing.
  expect(obs.domContainsPlaintext, "CONTROL: DOM must NOT contain plaintext when the worker is alive").toBe(false);
});

test("CSP — harness with worker-src 'none'", async ({ page, browserName }) => {
  test.setTimeout(120_000);

  R("");
  R("=".repeat(100));
  R(`CONDITION B — CSP: ${CSP_POLICY}   (harness page)`);
  R("=".repeat(100));

  const cap = capture(page);
  await installPageProbes(page);
  await applyCsp(page, CSP_POLICY);
  await page.goto("/csp-harness.html");
  await page.locator(".fieldshield-container").first().waitFor();
  await page.waitForTimeout(500);

  const consoleAtMount = cap.console.length;
  R(`  console messages at mount (before any typing): ${consoleAtMount}`);
  cap.console.forEach((c, i) => R(`    [${i}] ${c.type.toUpperCase()}: ${c.text}`));
  R("");

  await typeInto(page, "SSN", KNOWN_SSN);
  await typeInto(page, "Date of Birth", KNOWN_DOB);
  await typeInto(page, "Clinical Notes", KNOWN_NOTES);

  const consoleAfterTyping = cap.console.length;

  const obsSsn = await observeField(page, "SSN", KNOWN_SSN);
  const obsNotes = await observeField(page, "Clinical Notes", KNOWN_NOTES);
  const maskLayersOnPage = await page.locator(".fieldshield-mask-layer").count();
  const a11yInputsOnPage = await page.locator(".fieldshield-a11y-input").count();

  R("  -- Consequence 1: does the DOM hold plaintext? --");
  R(`  SSN field:`);
  R(`    typed value         : ${JSON.stringify(KNOWN_SSN)}`);
  R(`    input.value (DOM)   : ${JSON.stringify(obsSsn.domValue)}`);
  R(`    contains plaintext? : ${obsSsn.domContainsPlaintext}`);
  R(`    is scrambled ('x')? : ${obsSsn.domIsScrambled}`);
  R(`    input type attribute: ${obsSsn.inputType}`);
  R(`    input class         : ${obsSsn.inputClass}`);
  R(`  Clinical Notes field:`);
  R(`    typed value         : ${JSON.stringify(KNOWN_NOTES)}`);
  R(`    input.value (DOM)   : ${JSON.stringify(obsNotes.domValue)}`);
  R(`    contains plaintext? : ${obsNotes.domContainsPlaintext}`);
  R(`  .fieldshield-mask-layer count on page : ${maskLayersOnPage}`);
  R(`  .fieldshield-a11y-input count on page : ${a11yInputsOnPage}`);
  R("");

  // What the USER sees. The mask layer renders `masked`, which comes from the
  // worker. With a dead worker `masked` never updates, so this reveals whether
  // the failure is visible on screen or not.
  const maskText = await page
    .locator(".fieldshield-container")
    .filter({ hasText: "SSN" })
    .first()
    .locator(".fieldshield-mask-layer")
    .innerText();
  const realInputColor = await page
    .locator(".fieldshield-container")
    .filter({ hasText: "SSN" })
    .first()
    .locator("input")
    .evaluate((el) => getComputedStyle(el).color);

  R("  -- What is visible on screen for the SSN field --");
  R(`  mask layer innerText  : ${JSON.stringify(maskText)}`);
  R(`  real input text color : ${realInputColor}  (transparent => user reads the mask layer only)`);
  R("");

  // Does onWorkerError fire? README.md:427 and the prop docblock both say it
  // does NOT fire when a CSP blocks worker creation.
  const workerErrors = await page.evaluate(
    () => (window as unknown as { __workerErrors?: unknown[] }).__workerErrors ?? [],
  );
  R("  -- onWorkerError callback (README says it is NOT called for CSP failure) --");
  R(`  invocations captured  : ${workerErrors.length}`);
  workerErrors.forEach((e) => R(`    ${JSON.stringify(e)}`));
  R("");

  const probe = await page.evaluate(() =>
    (window as unknown as { __cspProbe: { submit: () => Promise<unknown> } }).__cspProbe.submit(),
  );
  const single = await page.evaluate(() =>
    (window as unknown as { __cspProbe: { getOne: (f: string) => Promise<unknown> } }).__cspProbe.getOne("ssn"),
  );
  const consoleAfterSubmit = cap.console.length;

  const viol = await page.evaluate(() => (window as unknown as { __cspViolations: unknown[] }).__cspViolations);
  const unhandled = await page.evaluate(() => (window as unknown as { __unhandled: string[] }).__unhandled);

  R("  -- Consequence 2: documented submit path --");
  R(`  collectSecureValues() resolved : ${(probe as { resolved: boolean }).resolved}`);
  R(`  returned object                : ${JSON.stringify((probe as { values: unknown }).values)}`);
  R(`  per-field string lengths       : ${JSON.stringify((probe as { lengths: unknown }).lengths)}`);
  R(`  threw / rejected?              : ${JSON.stringify((probe as { error: unknown }).error)}`);
  R(`  single getSecureValue('ssn')   : ${JSON.stringify(single)}`);
  R("");
  R("  -- Signal accounting --");
  R(`  console messages at mount        : ${consoleAtMount}`);
  R(`  console messages after typing    : ${consoleAfterTyping} (delta ${consoleAfterTyping - consoleAtMount})`);
  R(`  console messages after submit    : ${consoleAfterSubmit} (delta ${consoleAfterSubmit - consoleAfterTyping})`);
  R("");
  dumpCapture(cap, viol, unhandled);

  // Record the full capture for the report file.
  fs.mkdirSync(path.join(process.cwd(), "bench-results"), { recursive: true });
  fs.writeFileSync(
    path.join(process.cwd(), "bench-results", `crossengine-csp-harness-capture-${browserName}.json`),
    JSON.stringify({ probe, single, console: cap.console, pageErrors: cap.pageErrors, violations: viol, unhandled }, null, 2),
  );
});

test("CSP — real demo app with worker-src 'none'", async ({ page, browserName }) => {
  test.setTimeout(120_000);

  R("");
  R("=".repeat(100));
  R(`CONDITION C — CSP: ${CSP_POLICY}   (the shipped demo app, index.html)`);
  R("=".repeat(100));

  const cap = capture(page);
  await installPageProbes(page);
  await applyCsp(page, CSP_POLICY);
  await page.goto("/");
  await page.locator(".fieldshield-container").first().waitFor();
  await page.waitForTimeout(700);

  await typeInto(page, "Social Security Number", KNOWN_SSN);

  const obs = await observeField(page, "Social Security Number", KNOWN_SSN);
  const maskLayersOnPage = await page.locator(".fieldshield-mask-layer").count();

  R("  -- Consequence 1 on the shipped app --");
  R(`  typed value           : ${JSON.stringify(KNOWN_SSN)}`);
  R(`  input.value (DOM)     : ${JSON.stringify(obs.domValue)}`);
  R(`  contains plaintext?   : ${obs.domContainsPlaintext}`);
  R(`  input type attribute  : ${obs.inputType}`);
  R(`  input class           : ${obs.inputClass}`);
  R(`  .fieldshield-mask-layer count on page: ${maskLayersOnPage}`);
  R("");

  // Exercise the app's own submit handler, which calls collectSecureValues then
  // purgeSecureValues and writes the retrieved lengths into its event log.
  const submitBtn = page.locator("button", { hasText: "Submit" }).first();
  await submitBtn.click();
  await page.waitForTimeout(2000);

  const logText = await page.locator(".log-list").innerText().catch(() => "(log list not found)");
  const viol = await page.evaluate(() => (window as unknown as { __cspViolations: unknown[] }).__cspViolations);
  const unhandled = await page.evaluate(() => (window as unknown as { __unhandled: string[] }).__unhandled);

  R("  -- Consequence 2 via the app's own submit button --");
  R("  App.tsx builds its log detail from the collected values as:");
  R('    Object.values(values).filter(Boolean).map(v => `${v.length} chars`).join(" · ")');
  R("  so empty strings are dropped entirely. Security event log after submit:");
  logText.split("\n").forEach((l) => R(`    | ${l}`));
  R("");
  dumpCapture(cap, viol, unhandled);

  const outDir = path.join(process.cwd(), "bench-results");
  fs.mkdirSync(outDir, { recursive: true });
  const report = REPORT.join("\n");
  fs.writeFileSync(path.join(outDir, `crossengine-csp-worker-blocked-report-${browserName}.txt`), report, "utf8");
  console.log(report);
});
