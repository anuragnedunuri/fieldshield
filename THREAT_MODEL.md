# FieldShield Threat Model

**Version:** 1.0  
**Last updated:** 2026  
**Maintained by:** FieldShield maintainers

This document describes what FieldShield protects against, what it explicitly does not protect against, what assumptions it makes about the environment, and the residual risks that consuming applications must address independently.

This document is intended for security engineers, compliance officers, and auditors evaluating FieldShield for use in regulated environments including healthcare (HIPAA), financial services (PCI-DSS), and enterprise SaaS (SOC 2).

---

## Contents

- [Protected assets](#protected-assets)
- [Threats mitigated](#threats-mitigated)
- [Threats not mitigated](#threats-not-mitigated)
- [Environment assumptions](#environment-assumptions)
- [Architecture security properties](#architecture-security-properties)
- [Residual risks](#residual-risks)
- [Compliance mapping](#compliance-mapping)
- [Vulnerability disclosure](#vulnerability-disclosure)

---

## Protected assets

FieldShield protects the following data categories when entered into or pasted into a FieldShieldInput field:

**Personally Identifiable Information (PII)** — 6 built-in patterns

- US Social Security Numbers (SSN)
- Email addresses
- Phone numbers (US and international)
- Credit card numbers (Visa, Mastercard, Amex)
- Dates of birth
- US Tax IDs / EINs

**Healthcare identifiers** — 1 built-in pattern

- UK National Insurance Numbers (NIN) — equivalent of US SSN for UK residents

**Credentials and secrets** — 6 built-in patterns

- AI API keys (OpenAI, Anthropic, Google)
- AWS access keys (permanent and temporary)
- GitHub personal access tokens (all formats)
- Stripe API keys (secret, publishable, restricted)
- JSON Web Tokens (JWT)
- PEM private key blocks (RSA, EC, OpenSSH)

**Custom data types** defined by the consuming application via `customPatterns`.

**Opt-in protected assets** — available via `OPT_IN_PATTERNS`, not active by default

The following identifiers are available as opt-in patterns. They were excluded from the defaults because their regex structure produces high false positive rates in free-text and clinical note fields, which degrades usability without improving security. Enable them via `customPatterns` only on fields where the specific data type is the expected input.

- International Bank Account Numbers (IBAN) — `IBAN`
  Pattern `[A-Z]{2}\d{2}...` matches laboratory accession numbers, specimen container IDs, reagent lot codes, and GS1 product codes common in healthcare contexts.
- US DEA Registration Numbers — `DEA_NUMBER`
  Pattern `[A-Z]{2}\d{7}` matches pharmaceutical lot numbers, product batch codes, and laboratory reagent IDs common in clinical notes and pharmacy systems.
- Passport numbers (US, EU, India formats) — `PASSPORT_NUMBER`
  Pattern `[A-Z]{1,2}[0-9]{6,9}` matches medication lot numbers, ICD-10 codes, and specimen IDs.
- US National Provider Identifiers (NPI) — `NPI_NUMBER`
  Pattern `[12]\d{9}` matches any 10-digit number starting with 1 or 2; ubiquitous in free text.
- SWIFT / BIC codes — `SWIFT_BIC`
  Pattern `[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}` matches any 8-letter word; high false positive rate in clinical notes.

---

## Threats mitigated

### T1 — DOM-based value scraping

**Threat:** A browser extension, injected script, session recording tool (FullStory, LogRocket, Hotjar), or automated scraper reads `input.value` from the DOM to capture sensitive data entered by the user.

**Mitigation:** FieldShield writes only scrambled `x` characters to `input.value`. Newly typed characters are present in `input.value` only inside the change handler, which reads them and overwrites them before it returns. The canonical value is held in Web Worker memory (`internalTruth`), which is not reachable through DOM APIs. A plaintext copy is also kept on the main thread in `realValueRef` while the field is mounted, until `purge()` is called.

**Scope:** This mitigation covers `input.value` only. It does not cover the visible mask layer, which is a DOM text node containing all text that matches no pattern. See [N10](#n10--rendered-text-that-matches-no-pattern).

**Verification:** Confirmed by Playwright tests asserting that `input.value`, all element attributes, localStorage, sessionStorage, and cookies never contain typed sensitive data.

**Residual risk:** While the field is mounted, the real value also exists in `realValueRef` on the main thread, until `purge()` is called. See [N4](#n4--main-thread-access-to-realvalueref) and [Residual risks](#residual-risks).

---

### T2 — Clipboard exfiltration via copy

**Threat:** A user selects sensitive text and copies it to the clipboard, from which it may be pasted into an LLM chat interface, email, or unsecured application. A browser extension monitoring clipboard contents may also capture it.

**Mitigation:** FieldShield intercepts `copy` events and sets the clipboard content itself via `e.clipboardData.setData()`. When the selection contains a pattern match, it writes the masked text for the selection: matched characters as `█`, other characters as typed. When the selection contains no pattern match, the real selected text is copied. The selection range is mapped from scrambled DOM coordinates to real value coordinates, so only the selected portion is written.

**Scope:** The clipboard is protected only for pattern-matched text. Names, free text, and any selection that does not include a match reach the clipboard unchanged. Masking also depends on the worker's most recent output. If the worker is blocked or has reported an error (see T8), that output is empty and the real selected text is copied.

When masked text is written, the `onSensitiveCopyAttempt` callback fires with a `SensitiveClipboardEvent` payload containing the timestamp, field label, matched pattern names, masked preview, and event type — enabling real-time audit logging.

**Verification:** Confirmed by Playwright tests reading the real system clipboard after copying a pattern-matched value and asserting it contains `█` characters and not the real value.

---

### T3 — Clipboard exfiltration via cut

**Threat:** Same as T2 but via a cut operation. Additionally, cut operations must correctly update the field state — the cut portion must be removed from both the DOM and worker memory, and subsequent keystrokes must not produce spurious characters.

**Mitigation:** FieldShield handles `cut` events with the same handler as copy events, with the same rule: masked text goes to the clipboard when the selection contains a pattern match, and the real selected text otherwise. After the cut, the real value is spliced to remove the cut portion, the DOM is re-scrambled to match the new length, `processText` is called with the new value, and `setSelectionRange` restores the cursor via `requestAnimationFrame` so the DOM update has committed before cursor placement.

**Verification:** Playwright tests confirm that the DOM length shortens after a cut, the clipboard contains masked content, and typing after a full cut produces exactly one character — not a spurious extra character from DOM/ref desync.

---

### T4 — Sensitive data exposure via paste

**Threat:** A user pastes sensitive data from the clipboard into a field that should not accept it (e.g. a "reason for visit" free-text field that receives an SSN). The pasted data lands in the DOM and is captured by recording tools or read by extensions.

**Mitigation:** FieldShield intercepts paste events before the browser inserts clipboard content. Pasted text is scanned synchronously against all active patterns using the same pattern source strings the worker uses. The `onSensitivePaste` callback fires with the findings before the paste lands.

The consuming application can block the paste entirely by returning `false` from `onSensitivePaste` — the field reverts to its previous value and the clipboard content is discarded. The DOM is never updated with the sensitive content in the blocked case.

**Verification:** Unit tests confirm that `onSensitivePaste` returning `false` leaves the DOM unchanged, and that `onSensitivePaste` is not called for a paste blocked by `maxProcessLength` (preventing a misleading security event for reverted input).

---

### T5 — Accidental credential exposure in developer-facing inputs

**Threat:** A user pastes an API key, JWT, or private key into a support chat field, bug report form, or configuration panel. The credential is captured by session recording tools or stored in application logs.

**Mitigation:** FieldShield's credential patterns (`AI_API_KEY`, `AWS_ACCESS_KEY`, `GITHUB_TOKEN`, `STRIPE_KEY`, `JWT`, `PRIVATE_KEY_BLOCK`) detect and flag these values in any FieldShieldInput field. The clipboard interception (T2, T3) and paste detection (T4) apply equally to credential values.

---

### T6 — Denial of service via adversarial regex input

**Threat:** An attacker submits a very long, specially crafted string designed to cause catastrophic backtracking in one or more regex patterns, consuming all available CPU in the worker thread and causing the application to stop responding.

**Mitigation:** The `maxProcessLength` prop (default 100,000 characters) blocks any input that would exceed the limit before it reaches the worker. Input is blocked entirely — not truncated — because truncation would create a blind spot where sensitive data beyond the limit is never scanned. All processing runs in a Web Worker so even in the worst case the main thread UI remains responsive. Each pattern is individually wrapped in try/catch so a single misbehaving pattern cannot prevent other patterns from running.

**Residual risk:** The default limit of 100,000 characters may be insufficient for some attack scenarios. Applications with highly sensitive fields should consider lower limits via the `maxProcessLength` prop. Performance testing at the chosen limit is recommended before production deployment.

---

### T7 — Stale worker responses after unmount

**Threat:** A worker posts an UPDATE response in the same tick that `terminate()` is called during component unmount. The response arrives on the main thread after the component has unmounted, causing a state update on an unmounted component and potentially exposing stale sensitive data in React's component tree.

**Mitigation:** A `cancelled` boolean flag is declared inside the worker lifecycle effect. The cleanup function sets `cancelled = true` before calling `terminate()`. The `onmessage` handler checks this flag and discards any response that arrives after unmount. The flag uses closure-as-reference semantics — both the handler and the cleanup function share the same memory address, so the handler sees the updated value immediately.

---

### T8 — Worker initialization failure leaving field unprotected

**Threat:** The Web Worker fails to initialize — due to a strict CSP (`worker-src 'none'`), a sandboxed iframe context, or browser memory pressure — and the component renders without protection. The user continues to type, but no masking or pattern detection occurs. The form appears functional but sensitive data is unprotected.

**Mitigation (partial):** There are two failure paths, and only the first is handled.

1. **The `Worker` constructor throws.** Worker instantiation is wrapped in a try/catch. If `new Worker()` throws, `workerFailed` is set to `true` and the component falls back to `a11yMode`, a native `type="password"` input with browser-native masking. Pattern detection is not available in this state. A `console.error` fires so developers see the fallback in DevTools. `onWorkerError` is not called on this path.
2. **The constructor returns and the worker is blocked afterward.** This is what a CSP block does in every engine measured. `new Worker()` returns normally and the block arrives later as an `error` event. The try/catch is never reached and there is no fallback to `a11yMode`. `onWorkerError` is called once per field.

**Measured behavior under `worker-src 'none'`** (Chromium 145, Firefox 146, WebKit 26, production build, same result on all three):

- `input.value` is still scrambled. Scrambling runs on the main thread and does not need the worker.
- The mask layer is empty, so the field looks blank while the user types. No pattern detection runs and no findings are reported.
- `getSecureValue()` rejects after a 3000 ms timeout.
- `collectSecureValues()` resolves with `""` for every field. It logs one `console.warn` per field and does not reject.

**Known limitation:** A form that submits the result of `collectSecureValues()` sends empty strings for every protected field, with no error. This is silent data loss. No fix has shipped in v1.x.

**Required application controls:** Keep `worker-src 'self' blob:` in the page CSP. Pass `onWorkerError` to every field and block submission once it fires. Treat an empty string for a required field as a retrieval failure.

**Verification:** Playwright tests confirm the first path: when the Worker constructor is replaced with one that throws via `page.addInitScript`, all fields render `type=password` inputs and the scrambling overlay is absent. The second path is recorded in `bench-results/csp-worker-blocked-report.txt` and `bench-results/crossengine-csp-worker-blocked-report-{chromium,firefox,webkit}.txt`.

---

### T9 — Malformed worker message manipulating UI state

**Threat:** A malicious or malformed message is delivered to the worker's `onmessage` handler with unexpected payload types — for example, `masked` as a number or `findings` as a string. This could corrupt the `masked` display string or the `findings` array, causing the UI to show incorrect security state.

**Mitigation:** The `onmessage` handler validates payload structure before setting state — `typeof e.data.masked === "string"` and `Array.isArray(e.data.findings)` are both checked. Messages that fail validation are silently discarded. Only the message type `"UPDATE"` triggers state updates — all other message types are ignored.

**Verification:** Unit tests confirm that UPDATE messages with non-string `masked` or non-array `findings` are discarded and state remains unchanged.

---

## Threats not mitigated

### N1 — Kernel-level and debugger access

FieldShield does not protect against an attacker with kernel-level access to the host machine, a JavaScript debugger attached to the browser process, or a compromised browser itself. An attacker at this privilege level can inspect any memory in the process, including Web Worker memory.

**Why not mitigated:** No client-side JavaScript library can provide protection against an attacker at the operating system or debugger level. This is a fundamental constraint of the web platform.

**Recommendation:** Ensure users access your application only from managed, trusted devices in high-sensitivity environments. Consider step-up authentication for sensitive operations.

---

### N2 — OS-level keyloggers

FieldShield does not protect against keyloggers operating at the operating system level, outside the browser process. These tools intercept keystrokes before the browser receives them.

**Why not mitigated:** Same fundamental constraint as N1. No browser-based protection applies below the browser process boundary.

**Recommendation:** Managed device policies, EDR solutions, and device attestation are the appropriate controls for this threat.

---

### N3 — Network interception

FieldShield does not protect data in transit. Once `getSecureValue()` returns the plaintext to the application and the application sends it to a backend, FieldShield has no involvement in transmission security.

**Why not mitigated:** Network security is out of scope for a client-side input protection library.

**Recommendation:** Use TLS 1.2 or higher for all API endpoints that receive sensitive data. Do not log raw request bodies containing sensitive fields on the server.

---

### N4 — Main thread access to realValueRef

While the field is mounted, the real value exists in `realValueRef` on the main thread in addition to worker memory. The ref is not cleared when typing stops or when the field loses focus. It is cleared by `purge()`. This copy is required to reconstruct the real value character by character from DOM events. Without it, editing would be impossible.

A compromised third-party JavaScript library loaded on the same page, a React DevTools fiber traversal in development mode, or a debugger attached to the browser can read this value.

**Why not mitigated:** JavaScript is single-threaded on the main thread. Any code running on the main thread in the same browsing context can, in principle, access memory allocated by other code in that context. Complete isolation is not achievable in a browser-based JavaScript environment.

**Mitigation in place:** On the main thread the full value is stored in `realValueRef` (a React ref, not state). There is no at-rest state in which the value exists only in worker memory: the ref holds it until `purge()` is called. Text that matches no pattern is also present in the mask layer (see [N10](#n10--rendered-text-that-matches-no-pattern)).

**Recommendation:** Use Content Security Policy (CSP) to restrict which scripts can execute on your page. Audit all third-party JavaScript dependencies. Do not load analytics, marketing, or advertising scripts on pages containing FieldShieldInput fields.

---

### N5 — GET_TRUTH accessible to any main thread code

`getSecureValue()` opens a private `MessageChannel` and posts a `GET_TRUTH` message to the worker. Any code running on the main thread with access to the worker reference can call this method. A compromised third-party library loaded on the same page could call `getSecureValue()` on any mounted FieldShieldInput ref it can reach.

**Why not mitigated:** v1 does not implement authentication for `GET_TRUTH` calls. A one-time token mechanism is planned for v1.1.

**Recommendation:** Do not expose FieldShieldInput refs to third-party code. Keep refs scoped to the component or context that needs them. Audit third-party JavaScript loaded on pages containing sensitive fields.

---

### N6 — Unstructured PHI and context-dependent identifiers

FieldShield detects structured sensitive data with recognisable formats. It does not detect unstructured PHI such as patient names, street addresses, facility names, or free-text clinical descriptions.

These identifiers cannot be detected reliably with regex. `"John Smith"` as a patient name is structurally identical to `"John Smith"` as a company name. Named Entity Recognition (NER) with semantic context is required — not pattern matching.

Additionally, some identifiers detected by FieldShield are individually non-sensitive but become PHI in context. NPI numbers are publicly searchable via the CMS NPPES registry. SWIFT/BIC codes identify banks, not individuals. FieldShield detects both because they frequently appear alongside PHI in clinical and fintech form fields — the detection is a signal of likely combination sensitivity, not a guarantee.

**Why not mitigated:** Regex-based detection of free-text names and addresses produces an unacceptable false positive rate. A pattern broad enough to catch arbitrary names would flag ordinary prose constantly.

**Recommendation:** Implement server-side NER-based PHI detection for clinical notes fields. FieldShield provides defence-in-depth for structured identifiers — it is not a complete HIPAA de-identification solution. HIPAA's Safe Harbor method lists 18 identifier categories; FieldShield covers a subset.

---

### N7 — Cross-field sensitive data combination

FieldShield detects sensitive patterns within a single field. It does not detect that a first name in one field combined with an SSN in another field constitutes a HIPAA minimum necessary data set or a linkable record.

**Why not mitigated:** Cross-field awareness would require a shared context across independent field instances, which conflicts with the worker isolation architecture. `FieldShieldForm` with cross-field detection is planned for v2.0.

**Recommendation:** Implement combination detection at the application level using the `onChange` callback, which provides findings for each field without exposing the real value.

---

### N8 — Server-side exposure

FieldShield protects data on the client side during input. Once `collectSecureValues` or `getSecureValue` returns plaintext to the application and that data is sent to a backend, FieldShield has no involvement in server-side storage, logging, or access controls.

**Why not mitigated:** Server-side data protection is outside the scope of a client-side library.

**Recommendation:** Apply field-level encryption for sensitive data at rest. Use tokenization for payment card data. Implement appropriate access controls on APIs that receive sensitive fields.

---

### N9 — IME composition (v1)

Input Method Editors (CJK input, voice-to-text via browser) may not be correctly reconstructed in `realValueRef` during composition events. The real value stored in the worker may be incorrect for composed input.

**Why not mitigated:** IME composition support is planned for v1.1.

**Recommendation:** Do not deploy FieldShield for CJK language input in v1. Use `a11yMode` as a fallback if your user base requires IME input — in `a11yMode`, the browser handles value management directly.

---

### N10 — Rendered text that matches no pattern

FieldShield masks only text that matches an active pattern. The visible mask layer renders the worker's `masked` output, which is the typed text with matched spans replaced by `█`. Everything else is shown as typed. The mask layer is a DOM text node, so that text is readable through `textContent` and `document.body.innerText` as well as on screen.

A value that will match is also visible until the match completes. Measured on Chromium 145 (`bench-results/overlay-masking-lag-report.txt`): with `123-45-678` typed, one character short of the SSN pattern, `input.value` was `xxxxxxxxxx` and the mask layer `textContent` was `123-45-678`. At a 60 ms typing cadence the plaintext prefix was in the DOM for 483 ms of a 699 ms entry. The mask appeared one frame (16.8 ms) after the last character. A pasted SSN did not appear unmasked.

**Why not mitigated:** The overlay exists so the user can see and edit what they type. Detection needs the complete pattern, so a partial identifier cannot be masked ahead of time.

**Recommendation:** Use `a11yMode` (a native `type="password"` input) for fields where nothing should be visible. Do not rely on FieldShield to hide names, addresses, or free text from screen capture, screen-reading assistants, or tools that record rendered page text.

---

## Expanded Threat Landscape (April 2026)

### AI Screen-Reading Assistants

Microsoft Copilot Vision and Google Gemini Live are now globally available and can analyze browser content in real time. Microsoft explicitly states Copilot Vision "sees the page you're on and reads along with you." A user seeking help navigating a sensitive form inadvertently exposes all visible input values to the AI assistant's cloud inference pipeline. FieldShield scrambles `input.value`, and the visible overlay masks pattern-matched identifiers such as SSNs. An assistant that reads the screen or the rendered page text sees what the user sees: matched identifiers appear as `█`, and all other typed text is readable. That includes names, free text, and the prefix of an identifier that is still being typed. FieldShield does not hide that text from screen-reading assistants. See [N10](#n10--rendered-text-that-matches-no-pattern).

**References:**
- Microsoft Copilot Vision documentation: https://support.microsoft.com/en-us/topic/using-copilot-vision-with-microsoft-copilot-3c67686f-fa97-40f6-8a3e-0e45265d425f

---

### Browser Extensions with DOM Access

Research published by LayerX and covered by The Hacker News (April 2026) found that 99% of enterprises run at least one browser extension, and AI extensions are nearly 6x more likely to change their permissions over time. Any extension with scripting access to the DOM can read `input.value` directly. Vendor-specific opt-out attributes (`fs-exclude`, `data-private`) have no effect on extension-based access.

**References:**
- The Hacker News — Browser Extensions Are the New AI Consumption Channel (April 2026): https://thehackernews.com/2026/04/browser-extensions-are-new-ai.html
- LayerX Extension Security Report (2026)

---

## Environment assumptions

FieldShield's security properties depend on the following environment assumptions being true. If any assumption is violated, the protections described in [Threats mitigated](#threats-mitigated) may not hold.

**A1 — HTTPS is in use.** FieldShield does not verify this, but Web Workers are only available in secure contexts. Running FieldShield over HTTP in production is not supported and voids the isolation guarantee.

**A2 — The page loads over a trusted CDN or origin.** If the JavaScript bundle itself is compromised at the CDN or origin level, an attacker can modify FieldShield's source code before it reaches the browser. Subresource Integrity (SRI) hashes on script tags mitigate this.

**A3 — Third-party scripts on the page are trusted.** FieldShield cannot prevent a malicious third-party script from reading `realValueRef` on the main thread while the field is mounted. A strict Content Security Policy that whitelists only trusted script sources is the appropriate control.

**A4 — The browser is not compromised.** FieldShield assumes the browser correctly enforces the Web Worker isolation boundary. A compromised browser binary voids this assumption.

**A5 — The user's device is not compromised.** OS-level keyloggers and rootkits operate below the browser and cannot be addressed by any browser-based control.

**A6 — React DevTools are not enabled in production.** React DevTools can traverse the fiber tree and read ref values. FieldShield should not be deployed with React DevTools enabled in production builds.

**A7 — Content Security Policy restricts worker origins.** FieldShield's worker isolation guarantee is strongest when a `worker-src 'self' blob:` CSP directive is in place. Without it, a tampered build pipeline or compromised CDN could theoretically substitute a malicious worker. The CSP directive is not required for the library to function but is strongly recommended for regulated environments. If you set `worker-src`, it must include `blob:`. FieldShield's worker loads from a blob URL, and a policy that does not allow it blocks the worker with the consequences described in T8.

**A8 — The worker source has not been tampered with.** FieldShield's no-network guarantee is verifiable by inspecting `fieldshield.worker.ts` — it has zero imports and zero network API calls. If your build pipeline produces the worker from this source without modification, the guarantee holds. Subresource Integrity (SRI) verification on the worker script provides additional assurance.

---

## Architecture security properties

### Web Worker isolation

The Web Worker thread is a dedicated worker — it has no shared memory with the main thread. Communication is exclusively via `postMessage` and `MessageChannel`. The structured clone algorithm used by `postMessage` cannot transfer arbitrary object references, preventing the main thread from holding a reference to worker memory.

### MessageChannel point-to-point delivery

`GET_TRUTH` responses travel via a `MessageChannel` port, not via the broadcast `postMessage` channel. Browser extensions that monitor `window.postMessage` events cannot intercept `MessageChannel` messages because they are delivered directly to the specific port, not broadcast to all listeners on the page.

`port1` is explicitly closed after the response is received to release the port and eliminate any residual attack surface from an open channel.

### No-network guarantee

The worker contains no calls to `fetch()`, `XMLHttpRequest`, `WebSocket`, `EventSource`, or `navigator.sendBeacon()`. It communicates exclusively via `postMessage`. This is verifiable by inspecting the worker source directly — the `@security NO NETWORK ACCESS` comment at the top of the file is a documented, auditor-facing assertion of this property.

Enforce this guarantee at the infrastructure level with `worker-src 'self' blob:` in your Content Security Policy. See the [Content Security Policy](#content-security-policy) section of the README for a full recommended CSP configuration.

### Pattern source string design

Patterns are stored as plain regex source strings in `patterns.ts` and sent to the worker via the CONFIG message. This design means the worker has no static imports — it is entirely self-contained. The worker cannot be isolated from patterns by a bundler misconfiguration.

### No sensitive data in React state

The real value is stored in `realValueRef` (a React ref) rather than `useState`. State updates schedule re-renders and the state value is accessible through React's fiber tree. Ref values do not appear in React's state tree and do not trigger re-renders.

### Cancelled flag race guard

A `cancelled` boolean in the worker lifecycle effect prevents state updates from arriving after component unmount. This eliminates a class of race conditions where stale worker responses could update state in an unmounted component tree.

---

## Residual risks

| Risk                                                 | Severity | Mitigation in FieldShield                  | Recommended application control      |
| ---------------------------------------------------- | -------- | ------------------------------------------ | ------------------------------------ |
| `realValueRef` readable on main thread while mounted | Medium   | Stored in ref, not state; cleared by purge() | Strict CSP, third-party script audit, purge() after submit |
| `GET_TRUTH` callable by any main thread code         | Medium   | None in v1                                 | Scope refs, audit third-party JS     |
| Worker constructor throws                            | Medium   | Auto-fallback to a11yMode + console.error  | Surface a warning to the user        |
| Worker blocked by CSP: empty values submitted with no error | High | onWorkerError fires; no fallback; collectSecureValues does not reject | Keep worker-src 'self' blob:, handle onWorkerError, block submit |
| Unmatched text and partial identifiers visible in mask layer | Medium | None, by design                      | a11yMode for fields that must show nothing |
| Malformed worker message corrupting UI state         | Low      | Payload validated before state update      | None required                        |
| OS keylogger captures keystrokes                     | High     | None — out of scope                        | Managed devices, EDR                 |
| Debugger access to worker memory                     | High     | None — out of scope                        | Production build hardening           |
| IME composition value reconstruction                 | Low      | None in v1                                 | Use a11yMode for CJK input           |
| Regex backtracking beyond maxProcessLength           | Low      | maxProcessLength blocks input              | Set appropriate limit per field      |
| Server-side exposure after submission                | High     | None — out of scope                        | Field-level encryption, tokenization |
| Third-party script on same page                      | Medium   | None — out of scope                        | CSP script-src whitelist             |
| Unstructured PHI (names, addresses)                  | High     | None — regex cannot detect free-text names | Server-side NER-based PHI detection  |

---

## Compliance mapping

| Control                           | Framework          | FieldShield coverage                                                                              |
| --------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------- |
| Technical access controls on ePHI | HIPAA § 164.312(a) | `input.value` holds only scrambled characters; NPI and DEA patterns detect healthcare identifiers in forms |
| Audit controls                    | HIPAA § 164.312(b) | `useSecurityLog` provides structured clipboard and submission audit trail                         |
| Transmission security             | HIPAA § 164.312(e) | `MessageChannel` prevents broadcast interception — application must implement TLS                 |
| Protect stored cardholder data    | PCI-DSS Req 3      | `input.value` does not retain card numbers; digits are visible in the mask layer until the pattern matches. Application must implement server-side encryption |
| Protect web-facing applications   | PCI-DSS Req 6.4    | Copy and cut handlers write masked text to the clipboard instead of the real value when the selection contains a pattern match, which reduces clipboard-based skimming. Selections with no match are copied as typed. SWIFT/BIC detection (opt-in pattern) flags wire transfers |
| Logical access controls           | SOC 2 CC6.1        | `getSecureValue()` is the only public API that returns the full value; `input.value` holds only scrambled characters |
| Availability                      | SOC 2 A1           | `maxProcessLength` limits regex input size; the a11yMode fallback applies only if the Worker constructor throws. A CSP-blocked worker leaves value retrieval broken (see T8) |
| Change management                 | SOC 2 CC8.1        | All patterns versioned in `patterns.ts` — changes are tracked in git history and CHANGELOG        |

---

> **Note:** Threat model updated April 2026 to include AI screen-reading assistants and browser extensions as documented threat actors following industry research validation.

---

## Vulnerability disclosure

If you discover a security vulnerability in FieldShield, please report it responsibly.

**Do not** open a public GitHub issue for security vulnerabilities.

**Do** email the maintainer directly with a description of the vulnerability, steps to reproduce, and your assessment of severity. We will acknowledge receipt within 48 hours and aim to release a fix within 14 days for critical issues.

Security researchers who report valid vulnerabilities will be credited in the release notes unless they request anonymity.
