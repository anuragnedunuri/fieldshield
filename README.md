# FieldShield

Sensitive input protection for React applications. Keeps typed values out of `input.value`, masks pattern-matched identifiers on screen and on the clipboard, and provides structured security logging for HIPAA and PCI-DSS compliance. Text that matches no pattern stays visible. See [Known limitations](#known-limitations).

```tsx
<FieldShieldInput
  label="Social Security Number"
  onSensitiveCopyAttempt={(e) => log(e)}
  onSensitivePaste={(e) => false} // block sensitive pastes
/>
```

---

## Contents

- [How it works](#how-it-works)
- [Research](#research)
- [Installation](#installation)
- [Framework compatibility](#framework-compatibility)
- [Quick start](#quick-start)
- [Form library integration](#form-library-integration)
- [FieldShieldInput props](#fieldshieldinput-props)
- [Ref methods](#ref-methods)
- [Clipboard callbacks](#clipboard-callbacks)
- [maxProcessLength](#maxprocesslength)
- [Custom patterns](#custom-patterns)
- [Accessibility mode](#accessibility-mode)
- [useSecurityLog](#usesecuritylog)
- [collectSecureValues](#collectsecurevalues)
- [Built-in patterns](#built-in-patterns)
- [Content Security Policy](#content-security-policy)
- [Security architecture](#security-architecture)
- [Known limitations](#known-limitations)
- [Versioning and pattern updates](#versioning-and-pattern-updates)
- [TypeScript](#typescript)
- [Compliance notes](#compliance-notes)

---

## How it works

FieldShield protects against three attack vectors:

**DOM scraping** — Browser extensions, session recording tools (FullStory, LogRocket), and automated scrapers read `input.value` from the DOM. FieldShield keeps the canonical value in a Web Worker thread and writes only scrambled `x` characters back to `input.value` on every change, so code that reads `input.value` gets no real characters. Two limits apply. A plaintext copy is also held in a main-thread ref while the field is mounted. And the visible overlay is a DOM node that shows any text not matched by a pattern. See [Known limitations](#known-limitations).

**Clipboard exfiltration** — Users accidentally copy sensitive text into LLMs, email clients, or unsecured applications. FieldShield intercepts copy and cut events. When the selected text contains a pattern match, it writes the masked version of the selection to the clipboard, with each matched character replaced by `█`. Unmatched characters in the selection are copied as typed. When the selection contains no match, the real selected text is copied.

**Paste exposure** — Sensitive data pasted from another source lands in the DOM and may be captured by recording tools. FieldShield intercepts paste events, scans the pasted content against all active patterns, and fires `onSensitivePaste` with the findings. Returning `false` from the callback blocks the paste entirely.

---

## Research

FieldShield's architecture and measurements are described in a peer-reviewed paper:

> A. Nedunuri, "Browser-Layer PHI Protection via Web Worker Thread Isolation: Defending Healthcare Applications Against Session Recorders, Browser Extensions, and AI Vision APIs," in _2026 18th International Conference on Security of Information and Networks (SIN)_, IEEE, 2026. DOI: [10.1109/SIN71704.2026.11797333](https://doi.org/10.1109/SIN71704.2026.11797333)

The paper's measurements are reproducible with the harnesses documented in [`bench-results/`](./bench-results/README.md).

---

## Installation

```bash
npm install fieldshield
```

FieldShield requires React 18 or later.

Import the stylesheet once in your application entry point — FieldShield's component styles will not apply without it:

```ts
import "fieldshield/style";
```

---

## Framework compatibility

FieldShield's Web Worker is compiled and inlined into the bundle at build time. **No bundler configuration is required** — the worker loads via a blob URL embedded in `fieldshield.js`, so there is no separate worker file to serve or configure.

### Vite, Webpack 5, Parcel, esbuild, Rollup

Works out of the box. No configuration required.

### Next.js

No webpack configuration needed. The blob URL approach works in Next.js without any changes to `next.config.js`.

### Server-Side Rendering (SSR)

Web Workers are browser-only APIs. FieldShieldInput will throw if rendered on the server. Wrap it in a dynamic import with `ssr: false` in Next.js:

```tsx
import dynamic from "next/dynamic";

const FieldShieldInput = dynamic(
  () => import("fieldshield").then((m) => m.FieldShieldInput),
  { ssr: false },
);
```

### Browser extension conflicts

Some browser extensions inject content into form fields and may conflict with FieldShieldInput's scrambling overlay:

- **Grammarly** — injects spell-check nodes that attempt to correct scrambled `x` characters. FieldShieldInput sets `spellcheck="false"` automatically, but if you see Grammarly interference add `data-gramm="false" data-gramm_editor="false"` to the container via the `className` or wrap with a div containing those attributes.
- **LastPass / 1Password** — these tools look for `type="password"` fields. FieldShieldInput is not a password field and will not trigger autofill, which is correct behavior — users should not autofill SSNs or clinical notes.

### React 19

FieldShield works with React 19 without any configuration. The library uses
`forwardRef` internally which is deprecated but fully functional in React 19.
A migration to React 19's ref-as-prop pattern is under consideration for v2.

---

## Quick start

```tsx
import { useRef } from "react";
import { FieldShieldInput } from "fieldshield";
import type { FieldShieldHandle } from "fieldshield";
import "fieldshield/style";

export function PatientForm() {
  const ssnRef = useRef<FieldShieldHandle>(null);

  const handleSubmit = async () => {
    // Real value retrieved from isolated worker memory — never from the DOM
    const ssn = await ssnRef.current?.getSecureValue();
    await fetch("/api/patient", { body: JSON.stringify({ ssn }) });

    // Zero out worker memory after submission
    ssnRef.current?.purge();
  };

  return (
    <FieldShieldInput
      ref={ssnRef}
      label="Social Security Number"
      inputMode="numeric"
      maxLength={11}
      onSensitiveCopyAttempt={(e) => console.warn("Copy blocked:", e.findings)}
    />
  );
}
```

---

## Form library integration

### React Hook Form

React Hook Form's `register()` expects to read `e.target.value` synchronously on every keystroke. Because FieldShieldInput writes only scrambled `x` characters to `input.value`, standard `register()` will validate `"xxxxxxxxxxxx"` rather than the real value.

The correct pattern is to use RHF's `Controller` component and validate on submit using `getSecureValue()`:

```tsx
import { useRef } from "react";
import { useForm, Controller } from "react-hook-form";
import { FieldShieldInput, collectSecureValues } from "fieldshield";
import type { FieldShieldHandle } from "fieldshield";

export function PatientForm() {
  const { handleSubmit, control, setError } = useForm();
  const ssnRef = useRef<FieldShieldHandle>(null);

  const onSubmit = async () => {
    const { ssn } = await collectSecureValues({ ssn: ssnRef });

    // Validate the real value here
    if (!ssn.match(/^\d{3}-\d{2}-\d{4}$/)) {
      setError("ssn", { message: "Invalid SSN format" });
      return;
    }

    await fetch("/api/patient", { body: JSON.stringify({ ssn }) });
    ssnRef.current?.purge();
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <Controller
        name="ssn"
        control={control}
        render={() => (
          <FieldShieldInput
            ref={ssnRef}
            label="Social Security Number"
            inputMode="numeric"
            maxLength={11}
          />
        )}
      />
      <button type="submit">Submit</button>
    </form>
  );
}
```

The key shift is moving from synchronous per-keystroke validation to async on-submit validation. This is the correct mental model for any field where the value lives in isolated memory — validate at the point of use, not at the point of entry.

### Why not validate on every keystroke?

Standard form libraries validate on `onChange` using `e.target.value`. Because the real value lives in worker memory and `e.target.value` only contains scrambled characters, per-keystroke validation of the real value would require a `GET_TRUTH` round-trip on every keystroke — one async operation per character typed. This creates unnecessary load on the worker and introduces the async overhead that RHF's synchronous model is designed to avoid.

The recommended pattern is: validate format constraints via `maxLength` and `inputMode` during input, then validate the real value's content on submit.

### Formik

Same pattern as RHF — use `setFieldValue` in the submit handler after retrieving the real value:

```tsx
const formik = useFormik({
  initialValues: { ssn: "" },
  onSubmit: async () => {
    const { ssn } = await collectSecureValues({ ssn: ssnRef });
    if (!isValidSSN(ssn)) {
      formik.setFieldError("ssn", "Invalid SSN format");
      return;
    }
    await submitToBackend({ ssn });
    ssnRef.current?.purge();
  },
});
```

### Zod

Zod validation works naturally at the submit boundary:

```tsx
const schema = z.object({
  ssn: z.string().regex(/^\d{3}-\d{2}-\d{4}$/, "Invalid SSN format"),
});

const onSubmit = async () => {
  const values = await collectSecureValues({ ssn: ssnRef });
  const result = schema.safeParse(values);
  if (!result.success) {
    // handle errors
    return;
  }
  await submitToBackend(result.data);
};
```

---

### `label`

`string` — optional

Visible label text rendered above the field and linked via `htmlFor`/`id`. Also used as the field identifier in clipboard event payloads. When omitted no `<label>` is rendered and the field falls back to `"Protected field"` for screen reader announcements.

### `type`

`"text" | "textarea"` — default `"text"`

Renders a single-line `<input>` or a multi-line `<textarea>`. Textarea mode enables auto-grow — the field expands vertically as the user types past the initial height.

### `placeholder`

`string` — optional

Forwarded to the native `placeholder` attribute. Displayed in the mask layer when the field is empty.

### `disabled`

`boolean` — default `false`

Disables the field. Sets `data-disabled` on the container for CSS styling hooks.

### `required`

`boolean` — default `false`

Sets `aria-required` on the input so screen readers announce the field as mandatory.

### `maxLength`

`number` — optional

Native HTML `maxLength`. Use this for structured fields with known lengths — SSN (11), credit card (19), IBAN (34 max). Enforced by the browser before FieldShield processes the input.

### `rows`

`number` — default `3`

Initial visible row count. Only applies when `type="textarea"`. The field still auto-grows beyond this value.

### `inputMode`

`"text" | "numeric" | "decimal" | "tel" | "email" | "search" | "url" | "none"` — default `"text"`

Mobile keyboard hint. Does not affect value handling — the field always operates as `type="text"` internally to preserve DOM scrambling.

Use this instead of `type="number"` or `type="email"` — those change browser validation and value parsing in ways that break DOM scrambling.

```tsx
<FieldShieldInput inputMode="numeric" label="SSN" />
<FieldShieldInput inputMode="tel" label="Phone" />
```

### `className`

`string` — optional

Additional CSS class applied to the outermost container `<div>`, merged with the internal `fieldshield-container` class.

### `style`

`React.CSSProperties` — optional

Inline styles applied to the outermost container `<div>`.

### `onChange`

`(masked: string, findings: string[]) => void` — optional

Fires after each worker UPDATE response — whenever the masked value or findings change. Receives the masked display string and the current findings array. Never receives the real value.

```tsx
<FieldShieldInput
  label="Notes"
  onChange={(masked, findings) => {
    if (findings.length > 0) setHasSensitiveData(true);
  }}
/>
```

### `a11yMode`

`boolean` — default `false`

Disables DOM scrambling and renders a native `type="password"` input instead. Pattern detection and clipboard protection remain fully active.

Use this for WCAG 2.1 AA / Section 508 compliance — screen readers handle `type="password"` natively and cannot interact with the scrambled overlay used in standard mode. See [Accessibility mode](#accessibility-mode).

### `customPatterns`

`CustomPattern[]` — optional

Additional sensitive-data patterns layered on top of the built-in defaults. See [Custom patterns](#custom-patterns).

### `maxProcessLength`

`number` — default `100000`

Maximum number of characters sent to the worker for pattern detection. If the user types or pastes beyond this limit the input is **blocked** — the field reverts to its previous value.

Blocking rather than truncating is intentional. Truncation would create a blind spot where sensitive data beyond the limit is never scanned or protected.

> **Important:** Always wire up `onMaxLengthExceeded` for any field that uses `maxProcessLength`. Without it, the field silently stops accepting input with no explanation to the user.

```tsx
<FieldShieldInput
  label="Clinical Notes"
  type="textarea"
  maxProcessLength={50_000}
  onMaxLengthExceeded={(length, limit) =>
    setError(`Maximum ${limit.toLocaleString()} characters reached`)
  }
/>
```

This is distinct from `maxLength` — `maxLength` restricts the browser input, `maxProcessLength` caps worker processing. For structured fields with known lengths, use `maxLength`. For free-text fields where longer input is valid but should be bounded, use `maxProcessLength`.

### `onMaxLengthExceeded`

`(length: number, limit: number) => void` — optional

Called when input is blocked because it exceeds `maxProcessLength`. Use this to surface a character count warning or error message to the user.

A `console.warn` fires automatically even without this callback so developers see the block in DevTools.

### `onWorkerError`

`(error: ErrorEvent) => void` — optional

Called when the Web Worker encounters a runtime error. When this fires, FieldShieldInput has already reset `masked` and `findings` to empty so the field does not freeze showing stale warnings.

The worker is not terminated on error — a transient error may not affect subsequent messages. If errors persist, surface a warning and ask the user to refresh.

> **Note:** This callback is called when a Content Security Policy blocks the worker. In the engines measured (Chromium 145, Firefox 146, WebKit 26), `new Worker()` does not throw under `worker-src 'none'`. The block arrives afterward as an `error` event, so `onWorkerError` fires once per field and the field does **not** switch to `a11yMode`.
>
> The `a11yMode` fallback runs only if the `Worker` constructor throws synchronously. In that case this callback is not called and the failure is logged to `console.error`. Do not rely on either path alone. See [Behavior when the worker is blocked](#behavior-when-the-worker-is-blocked).

```tsx
<FieldShieldInput
  label="SSN"
  onWorkerError={(e) => {
    console.error("Worker error:", e.message);
    setFieldError("Worker unavailable — please refresh");
  }}
/>
```

### `onFocus`

`(e: React.FocusEvent) => void` — optional

Forwarded from the underlying input element.

### `onBlur`

`(e: React.FocusEvent) => void` — optional

Forwarded from the underlying input element.

### `onSensitiveCopyAttempt`

`(event: SensitiveClipboardEvent) => void` — optional

Fired when the user copies or cuts a selection that contains a pattern match. In that case the clipboard receives the masked text for the selection instead of the real value. It is not fired, and the real selected text is copied, when the selection contains no match, even if another part of the field does. Use this to surface a toast notification or write a security audit log.

### `onSensitivePaste`

`(event: SensitiveClipboardEvent) => boolean | void` — optional

Fired when the user pastes content that contains sensitive patterns.

Return `false` to block the paste — the field reverts to its previous value and the clipboard content is discarded. Return nothing or `true` to allow the paste to proceed.

```tsx
// Block sensitive pastes
onSensitivePaste={(e) => {
  auditLog(e);
  return false;
}}

// Allow sensitive pastes but log them
onSensitivePaste={(e) => {
  auditLog(e);
  // return nothing — paste proceeds
}}
```

---

## Ref methods

Attach a ref typed as `FieldShieldHandle` to access imperative methods.

```tsx
const ref = useRef<FieldShieldHandle>(null);
<FieldShieldInput ref={ref} label="SSN" />;
```

### `getSecureValue()`

`() => Promise<string>`

Retrieves the real, unmasked value from the worker's isolated memory via a private `MessageChannel`. The value travels point-to-point — browser extensions monitoring `postMessage` on the page cannot intercept it.

Rejects with a timeout error if the worker does not respond within 3 seconds.

**Always handle the rejection.** A rejected `getSecureValue()` means the worker is unavailable — the field value is lost and the form cannot be submitted safely. Do not silently swallow the error.

```ts
const handleSubmit = async () => {
  try {
    const value = await ref.current?.getSecureValue();
    await fetch("/api/save", { body: JSON.stringify({ value }) });
  } catch (err) {
    // Worker timed out or was terminated — surface an error to the user
    setSubmitError(
      "Unable to retrieve field value securely. Please refresh and try again.",
    );
    return;
  }
};
```

**Session timeout pattern** — for HIPAA compliance, call `purgeSecureValues` when the session expires to ensure worker memory is zeroed before the user is logged out:

```ts
// On session timeout or logout
const handleSessionEnd = () => {
  purgeSecureValues(refs); // zero all workers simultaneously
  redirectToLogin();
};
```

### `purge()`

`() => void`

Zeros out the stored value in worker memory. Call this immediately after `getSecureValue()` resolves and the data has been sent to your backend.

```ts
const value = await ref.current?.getSecureValue();
await sendToBackend(value);
ref.current?.purge(); // fire and forget
```

---

## Clipboard callbacks

Both `onSensitiveCopyAttempt` and `onSensitivePaste` receive a `SensitiveClipboardEvent` payload:

```ts
interface SensitiveClipboardEvent {
  timestamp: string; // ISO 8601
  fieldLabel: string; // the label prop value
  findings: string[]; // e.g. ["SSN", "EMAIL"]
  masked: string; // masked preview with █ characters
  eventType: "copy" | "cut" | "paste";
}
```

`masked` contains only the selected/pasted portion with sensitive spans replaced by `█`. The length is preserved so the structure is visible — `"SSN: ███-██-████"` rather than a uniform block.

---

## maxProcessLength

The default of `100_000` characters is large enough for legitimate clinical notes and free-text fields while protecting against denial-of-service via adversarially crafted regex inputs.

For structured fields with known maximum lengths, use `maxLength` instead — the browser enforces it before FieldShield processes anything, which is more efficient.

```tsx
// Structured field — browser enforces 11 chars, worker never sees more
<FieldShieldInput label="SSN" maxLength={11} />

// Free text — worker processes up to 100k chars
<FieldShieldInput label="Clinical Notes" type="textarea" />

// Custom limit
<FieldShieldInput
  label="Notes"
  maxProcessLength={50_000}
  onMaxLengthExceeded={(length, limit) =>
    setError(`Input too long — maximum ${limit.toLocaleString()} characters`)
  }
/>
```

---

## Custom patterns

Pass an array of `CustomPattern` objects to detect additional sensitive data types specific to your application.

```tsx
<FieldShieldInput
  label="Employee Record"
  customPatterns={[
    { name: "EMPLOYEE_ID", regex: "EMP-\\d{6}" },
    { name: "BADGE_NUMBER", regex: "\\bBDG-[A-Z]{2}\\d{4}\\b" },
  ]}
  onSensitiveCopyAttempt={(e) => log(e.findings)}
/>
```

Custom patterns are layered on top of the built-in defaults — both sets run on every keystroke. If a custom pattern has the same name as a built-in, it overrides the built-in for that field.

```ts
interface CustomPattern {
  name: string; // shown in findings arrays
  regex: string; // regex source string — no delimiters, no flags
  // use double backslashes: "\\d{6}" not "\d{6}"
}
```

The worker applies `gi` flags automatically. Order is preserved — patterns run in array order.

---

## Accessibility mode

Standard mode uses a DOM scrambling overlay that is invisible to sighted users but incompatible with some screen readers. Enable `a11yMode` for WCAG 2.1 AA / Section 508 compliance:

```tsx
<FieldShieldInput ref={ref} label="SSN" a11yMode />
```

In `a11yMode`:

- A native `type="password"` input is rendered
- The browser's built-in password masking handles visual output
- Pattern detection still runs through the worker on every keystroke
- Clipboard protection remains fully active
- The scrambling overlay is not rendered

Use `a11yMode` when your users rely on screen readers (VoiceOver, NVDA, JAWS) or when WCAG compliance is required.

---

## useSecurityLog

Maintains a capped, auto-timestamped log of FieldShield security events suitable for real-time audit displays and HIPAA audit trail requirements.

```tsx
import { useSecurityLog } from "fieldshield";

const { events, makeClipboardHandler, pushEvent, clearLog } = useSecurityLog({
  maxEvents: 20, // default
});

<FieldShieldInput
  label="SSN"
  onSensitiveCopyAttempt={makeClipboardHandler("copy_cut")}
  onSensitivePaste={makeClipboardHandler("paste")}
/>;

// Display the log
{
  events.map((ev) => (
    <div key={ev.id}>
      {ev.timestamp} — {ev.type} — {ev.field} — {ev.findings.join(", ")}
    </div>
  ));
}
```

### `makeClipboardHandler(context)`

Returns a ready-to-wire `SensitiveClipboardEvent` handler.

- Pass `"copy_cut"` for `onSensitiveCopyAttempt` — inspects `e.eventType` internally to distinguish `COPY_BLOCKED` from `CUT_BLOCKED`
- Pass `"paste"` for `onSensitivePaste` — maps to `PASTE_DETECTED`

### `pushEvent(event)`

Push any event manually — use for `SUBMIT` and `PURGE` events:

```ts
pushEvent({
  field: "All fields",
  type: "SUBMIT",
  findings: [],
  detail: "3 fields submitted",
});
```

### `clearLog()`

Empties the events array and resets the ID counter.

### Event types

`COPY_BLOCKED` | `CUT_BLOCKED` | `PASTE_DETECTED` | `SUBMIT` | `PURGE` | `CUSTOM`

### Event shape

```ts
interface SecurityEvent {
  id: number; // auto-incrementing, stable React key
  timestamp: string; // from Date.toLocaleTimeString()
  field: string; // field label or custom identifier
  type: SecurityEventType;
  findings: string[]; // pattern names active at time of event
  detail?: string; // truncated masked preview (32 chars)
}
```

---

## collectSecureValues

Retrieves real values from multiple FieldShieldInput fields in parallel via `Promise.allSettled`. No plaintext exists on the main thread until this call resolves.

```tsx
import { useRef } from "react";
import {
  FieldShieldInput,
  collectSecureValues,
  purgeSecureValues,
} from "fieldshield";
import type { FieldShieldHandle } from "fieldshield";

export function PatientForm() {
  const ssnRef = useRef<FieldShieldHandle>(null);
  const notesRef = useRef<FieldShieldHandle>(null);
  const emailRef = useRef<FieldShieldHandle>(null);

  const refs = { ssn: ssnRef, notes: notesRef, email: emailRef };

  const handleSubmit = async () => {
    const values = await collectSecureValues(refs);
    // values = { ssn: "123-45-6789", notes: "...", email: "..." }

    await fetch("/api/patient", {
      method: "POST",
      body: JSON.stringify(values),
    });

    purgeSecureValues(refs); // zero all workers simultaneously
  };

  return (
    <>
      <FieldShieldInput ref={ssnRef} label="SSN" />
      <FieldShieldInput ref={notesRef} label="Clinical Notes" type="textarea" />
      <FieldShieldInput ref={emailRef} label="Email" />
      <button onClick={handleSubmit}>Submit</button>
    </>
  );
}
```

Null or unmounted refs resolve to `""` rather than throwing — a missing optional field never blocks form submission. Rejected fields also resolve to `""` with a `console.warn` identifying the field name.

`purgeSecureValues` calls `purge()` on every ref simultaneously. It is fire-and-forget — no await needed. The PURGE message is processed after the GET_TRUTH reply because both travel through the same worker message queue in order.

---

## Built-in patterns

All patterns apply `gi` flags — case-insensitive and global. Patterns are designed for a security context: false negative rate is minimized over false positive rate because a missed sensitive value is worse than a false positive that briefly highlights a non-sensitive number.

**13 built-in patterns active by default.** Five additional patterns (`IBAN`, `DEA_NUMBER`, `SWIFT_BIC`, `NPI_NUMBER`, `PASSPORT_NUMBER`) are available as [opt-in patterns](#opt-in-patterns) due to high false positive rates in free-text fields.

### PII patterns

| Pattern         | Matches                                                                              |
| --------------- | ------------------------------------------------------------------------------------ |
| `SSN`           | `123-45-6789` · `123 45 6789` · `123.45.6789` · `123456789`                          |
| `EMAIL`         | RFC 5321 compatible — `user@example.com`, plus addressing, subdomains                |
| `PHONE`         | US all formats · `+44` UK · `+91` India · `+353` Ireland · `+86` China and more      |
| `CREDIT_CARD`   | Visa 16-digit · Mastercard · Amex 15-digit — with or without spaces/hyphens          |
| `DATE_OF_BIRTH` | `MM/DD/YYYY` · `MM-DD-YYYY` · `MM.DD.YYYY` · `YYYY-MM-DD` · `YYYY/MM/DD` (1900–2099) |
| `TAX_ID`        | EIN `12-3456789` · 9-digit no separator                                              |

### Healthcare and international identifiers

| Pattern  | Matches                                                                           |
| -------- | --------------------------------------------------------------------------------- |
| `UK_NIN` | UK National Insurance Number — `AB 12 34 56 C` (spaced) or `AB123456C` (compact) |

### Credential patterns

These patterns are designed for developer-facing inputs — config panels, support chat, API key management UIs. Consumer-facing deployments can safely ignore them — a user entering their SSN will never trigger `GITHUB_TOKEN` or `JWT`.

| Pattern             | Matches                                                                     |
| ------------------- | --------------------------------------------------------------------------- |
| `AI_API_KEY`        | OpenAI `sk-` (all generations) · Anthropic `sk-ant-api03-` · Google `AIza`  |
| `AWS_ACCESS_KEY`    | `AKIA` permanent · `ASIA` temporary credential prefix                       |
| `GITHUB_TOKEN`      | `ghp_` · `gho_` · `ghs_` · `ghu_` · `github_pat_`                           |
| `STRIPE_KEY`        | `sk_live_` · `sk_test_` · `pk_live_` · `pk_test_` · `rk_live_` · `rk_test_` |
| `JWT`               | Three base64url segments starting with `eyJ`                                |
| `PRIVATE_KEY_BLOCK` | `-----BEGIN [RSA\|EC\|OPENSSH] PRIVATE KEY-----`                            |

### Overriding a built-in pattern

Pass a custom pattern with the same name to override the built-in for that field:

```tsx
// Replace the built-in SSN pattern with a stricter version for this field
<FieldShieldInput
  customPatterns={[{ name: "SSN", regex: "\\b\\d{3}-\\d{2}-\\d{4}\\b" }]}
/>
```

---

## Opt-in patterns

Some patterns are too broad to enable on every field. These four are excluded from the defaults because their regex structure matches common non-sensitive strings in clinical notes, pharmacy systems, and general free-text:

| Pattern           | Why it's opt-in                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `IBAN`            | Two letters + two digits + alphanumeric groups — matches lab accession numbers, lot codes |
| `DEA_NUMBER`      | Two letters + seven digits — matches any pharmaceutical lot number (`AB1234567`)          |
| `SWIFT_BIC`       | Eight uppercase letters — matches common words ("NEPHROPATHY", "PENICILLIN")              |
| `NPI_NUMBER`      | Ten digits starting with 1 or 2 — matches timestamps, order IDs, phone numbers           |
| `PASSPORT_NUMBER` | One or two letters + six to nine digits — matches ICD-10 codes, specimen IDs             |

> **Only add these to fields where that specific data type is the expected input.** Adding `NPI_NUMBER` to a clinical notes field will flag nearly every number entered.

### Usage

`OPT_IN_PATTERNS` values are regex source strings (the same type as `customPatterns.regex`), not `RegExp` objects. Pass them directly:

```tsx
import { FieldShieldInput, OPT_IN_PATTERNS } from "fieldshield";

// Wire transfer form — a BIC code is the only expected value here
<FieldShieldInput
  label="Bank (SWIFT/BIC)"
  customPatterns={[{ name: "SWIFT_BIC", regex: OPT_IN_PATTERNS.SWIFT_BIC }]}
/>

// Provider credentialing form — an NPI is the only expected value here
<FieldShieldInput
  label="Provider NPI"
  customPatterns={[{ name: "NPI_NUMBER", regex: OPT_IN_PATTERNS.NPI_NUMBER }]}
/>
```

The 14 built-in patterns stay active — `customPatterns` layers on top of them, it does not replace them.

---

## Content Security Policy

FieldShield's worker isolation guarantee can be enforced at the infrastructure level using Content Security Policy headers. Add the following directives to your CSP:

```
Content-Security-Policy:
  worker-src 'self' blob:;
  script-src 'self';
```

**`worker-src 'self' blob:`** — the `blob:` source is **required**. FieldShield's worker loads via a blob URL embedded in the bundle. Without `blob:` the worker is blocked by CSP. The field does not fall back to `a11yMode` when that happens, and value retrieval returns empty strings. See [Behavior when the worker is blocked](#behavior-when-the-worker-is-blocked).

**`script-src 'self'`** — restricts all script execution to same-origin. Combined with `worker-src`, this ensures neither the main thread nor the worker can load or execute scripts from external origins.

### Behavior when the worker is blocked

This is a known limitation in v1.x. If the CSP does not allow `blob:` workers, the field does not fail cleanly. There is no automatic fallback to `a11yMode`. The field stays mounted and accepts typing, but value retrieval is broken.

Measured under `worker-src 'none'` on Chromium 145, Firefox 146, and WebKit 26, production build. The result was the same on all three engines. Raw output is in [`bench-results/csp-worker-blocked-report.txt`](./bench-results/csp-worker-blocked-report.txt) and the `bench-results/crossengine-csp-worker-blocked-report-*.txt` files.

| Behavior | Result |
| --- | --- |
| `a11yMode` fallback | Not activated. `new Worker()` does not throw, so the `try/catch` that triggers the fallback is never reached. |
| `onWorkerError` | Called once per field, at mount. |
| DOM scrambling | Still works. `input.value` contains only `x` characters. Scrambling runs on the main thread and does not need the worker. |
| Visible text | The field looks empty while the user types. The overlay renders only worker output, and none arrives. |
| Pattern detection | None. No findings are reported. |
| `getSecureValue()` | Rejects after a 3000 ms timeout. |
| `collectSecureValues()` | Resolves with `""` for every field. It logs one `console.warn` per field and does not reject. |

The last row is the one that matters. A form that submits the result of `collectSecureValues()` sends an empty string for every protected field, with no error. This is silent data loss, and the returned object looks the same as a form the user left blank.

The browser also fires a `securitypolicyviolation` event on `document` for each blocked worker, with `blockedURI: "blob"`.

**What integrators should do:**

1. Keep `worker-src 'self' blob:` in the CSP of every page that renders a FieldShield field.
2. Pass `onWorkerError` to every field and block submission once it has fired.
3. Treat an empty string for a required field as a retrieval failure, not as user input.

```tsx
const [workerDown, setWorkerDown] = useState(false);

<FieldShieldInput
  ref={ssnRef}
  label="SSN"
  onWorkerError={() => setWorkerDown(true)}
/>;

const handleSubmit = async () => {
  if (workerDown) {
    setError("Secure input is unavailable. Please refresh the page.");
    return;
  }

  const values = await collectSecureValues({ ssn: ssnRef });

  // collectSecureValues returns "" both for a blank field and for a
  // failed retrieval. Check required fields before sending anything.
  if (values.ssn === "") {
    setError("Could not read the field value. Nothing was submitted.");
    return;
  }

  await submitToBackend(values);
};
```

### No-network guarantee

The FieldShield worker makes no network requests of any kind. It contains no calls to `fetch()`, `XMLHttpRequest`, `WebSocket`, `EventSource`, or `navigator.sendBeacon()`. Communication is exclusively via `postMessage` with the main thread.

This guarantee is verifiable by inspecting `fieldshield.worker.ts` directly — the file has zero imports and zero network API calls. The `@security NO NETWORK ACCESS` comment at the top of the worker file is intended for auditors who need documented evidence of this property.

### Full recommended CSP for FieldShield deployments

```
Content-Security-Policy:
  default-src 'self';
  script-src 'self';
  worker-src 'self' blob:;
  connect-src 'self' https://your-api.example.com;
  style-src 'self' 'unsafe-inline';
  img-src 'self' data:;
  frame-ancestors 'none';
```

Adjust `connect-src` to include only the API endpoints your application needs. The `frame-ancestors 'none'` directive prevents clickjacking attacks on forms containing sensitive fields.

---

## Security architecture

### Web Worker isolation

The canonical input value (`internalTruth`) is held in a dedicated Web Worker thread. The worker sends it back to the main thread only through a private `MessageChannel`, in response to an explicit `GET_TRUTH` message. Browser extensions monitoring `postMessage` on the page cannot intercept `MessageChannel` port messages because they are point-to-point, not broadcast.

The worker is not the only place the plaintext exists. The component also keeps a copy on the main thread in `realValueRef` for as long as the field is mounted, until `purge()` is called. It needs this copy to rebuild the value from DOM edit events. See [`realValueRef` on the main thread](#realvalueref-on-the-main-thread).

### DOM scrambling

Every non-newline character in `input.value` is replaced with `x` when the change event is handled. Code that reads `.value` (scrapers, browser extensions, session recording tools that capture input values) sees only `xxxxxxxxxx`. Newly typed characters are present in `input.value` only inside the change handler, which reads them and overwrites them before it returns.

The real input is transparent. Keyboard events and cursor positioning happen on it. What the user sees is a separate mask layer positioned over it, which renders the worker's `masked` output. That layer is a DOM text node. It contains the typed text with only pattern-matched spans replaced by `█`, so text that matches no pattern is readable there, on screen and through `textContent`. See [Only pattern-matched text is masked](#only-pattern-matched-text-is-masked).

### Clipboard masking

Copy and cut events are intercepted via `onCopy`/`onCut` handlers. When the selected range contains a pattern match, `e.clipboardData.setData()` writes the masked string for that range (matched characters as `█`, other characters as typed) rather than the real value. When the selected range contains no match, the real selected text is written. The selection range is mapped from the scrambled DOM coordinates to the real value coordinates, so only the selected portion is written in either case.

Masking uses the worker's most recent `masked` output. If the worker is blocked or has reported an error, that output is empty, no match is found in the selection, and the real selected text is copied.

### Paste scanning

Paste events are intercepted before the browser inserts clipboard content. The pasted text is scanned synchronously against all active patterns using the same pattern source strings the worker uses — guaranteeing the pre-scan is always in sync with the worker scan. The `onSensitivePaste` callback fires before the paste lands, allowing real-time audit logging.

### Memory purge

The `PURGE` message zeros `internalTruth` in worker memory and posts a `PURGED` confirmation. This provides demonstrable evidence of data disposal for HIPAA and PCI-DSS compliance audits. Calling `purge()` on the field ref also clears the main-thread copy in `realValueRef` and empties the DOM input.

### Upgrading within the 1.x line

Upgrading within the 1.x line is safe for security review. Every release from v1.1.0 through v1.1.4 has been a CSS or UX refinement — the Web Worker isolation, DOM scrambling, `MessageChannel`-based `GET_TRUTH` delivery, clipboard interception, paste pre-scan, and pattern detection contracts are identical to v1.0.0. Consumers who reviewed FieldShield's threat model at v1.0 adoption do not need to re-review their security assumptions for any 1.1.x upgrade. The architectural pillars listed above are the contract the library makes with the threat model — none of them have changed since the initial release.

---

## Known limitations

### `realValueRef` on the main thread

While the field is mounted, the plaintext exists in two places: worker memory (`internalTruth`) and a React ref on the main thread (`realValueRef`). The ref is not cleared when the user stops typing or when the field loses focus. It holds the value until `purge()` is called. The ref is required to reconstruct the real value from DOM events. Without it, character-by-character editing would be impossible.

In React DevTools, a sufficiently privileged browser extension, or a debugger attached to the page, `realValueRef.current` is readable. The design keeps the real characters out of `input.value`, which protects against code that reads input values. It does not protect against code that can read main-thread memory, such as an attacker with debugger access to the page. Call `purge()` after submit to clear both copies.

### Only pattern-matched text is masked

FieldShield does not hide everything the user types. The visible overlay shows the typed text with only pattern-matched spans replaced by `█`. An SSN such as `123-45-6789` is masked once the full pattern matches. Names, addresses, and other free text match no pattern and stay visible.

Two consequences, both measured on Chromium 145 ([`bench-results/overlay-masking-lag-report.txt`](./bench-results/overlay-masking-lag-report.txt)):

- **Unmatched text is in the DOM.** The overlay is a DOM text node. Its `textContent` holds every character that is not part of a match, and that text also appears in `document.body.innerText`. Anything that reads the screen or the rendered page text can read it. Only `input.value` is scrambled.
- **A matched value is visible until the pattern completes.** While an SSN was typed one character at a time, the overlay showed the plaintext prefix, up to 10 of 11 characters (`123-45-678`), until the last digit completed the match. The mask appeared one frame (16.8 ms) later. A pasted SSN did not appear unmasked.

If a field must show nothing on screen, use `a11yMode`, which renders a native `type="password"` input. Note that `a11yMode` disables DOM scrambling, so `input.value` holds the real value in that mode.

### Worker blocked by Content Security Policy

If the page CSP does not allow `blob:` workers, the field does not fall back to `a11yMode`. `onWorkerError` fires, the field looks empty while the user types, and `collectSecureValues()` resolves with empty strings and no error, so a form can submit empty values. Keep `worker-src 'self' blob:` in your CSP and handle `onWorkerError`. See [Behavior when the worker is blocked](#behavior-when-the-worker-is-blocked).

### Undo (Ctrl+Z)

FieldShield does not handle or suppress browser undo in v1.x. The component registers no `keydown` or `beforeinput` handler, so Ctrl+Z and Ctrl+Shift+Z go to the browser. No fix has shipped.

Measured on Chromium 145 ([`bench-results/undo-behavior-report.txt`](./bench-results/undo-behavior-report.txt)): Ctrl+Z fired a `historyUndo` input event, and afterward the stored value, `input.value`, and the overlay were all unchanged. In practice undo and redo do not restore earlier text in a protected field. No plaintext appeared in `input.value`, and the DOM and worker value lengths stayed equal. Other engines were not measured.

### `getSecureValue()` on unmount

If `getSecureValue()` is called after the component unmounts, the worker has already been terminated and `workerRef.current` is null. The call resolves to `""` immediately. Always call `getSecureValue()` before triggering any navigation or unmount.

### `onBlur` / `handleBlur` zeroing `realValueRef`

FieldShield does not zero `realValueRef` on blur. The async `getSecureValue()` call on re-focus creates a race condition — the user might focus the field and immediately submit before the worker responds. The value is preserved across focus changes. Document this expectation in your threat model if required by your compliance framework.

### IME composition (CJK input)

Composed input via Input Method Editors (Chinese, Japanese, Korean) is not supported in v1. Characters entered via IME may not be reconstructed correctly in `realValueRef`. Deferred to a future release.

### Voice dictation

Third-party voice dictation software (Dragon NaturallySpeaking, etc.) injects text via OS-level events rather than standard DOM events. FieldShield cannot guarantee correct value reconstruction for voice-dictated input.

### Drag-and-drop text

Dragging text within the field to rearrange it is not supported. The reconstructed real value may be incorrect after an in-field drag operation.

### Tab character

Tab characters in textarea fields produce a visual drift between the mask layer and the real input cursor position. The stored real value remains correct — only the visual alignment is affected.

### No `name` prop — native form submission not supported

FieldShieldInput does not accept a `name` prop and does not support native HTML form submission via `<form>`. Because `input.value` always contains scrambled `x` characters, a native form submit would send garbage to the server.

Always use `getSecureValue()` or `collectSecureValues()` on submit — never rely on the DOM value.

### Font and CSS lockdown

**FieldShield forces a monospace font stack on both the mask layer and the real input.** As of v1.1.4:

```css
.fieldshield-mask-layer,
.fieldshield-real-input,
.fieldshield-grow {
  font-family: ui-monospace, "Cascadia Code", "Source Code Pro",
    Menlo, Consolas, "DejaVu Sans Mono", monospace !important;
}
```

This is structural, not stylistic. `input.value` contains scrambled `x` characters while the mask layer renders the actual typed text with `█` for sensitive spans — two different strings that must render at identical per-character advances for the caret to stay aligned with the visible characters. Monospace is the only font class where different strings have the same partial-sum widths. Targeting `.fieldshield-mask-layer` or `.fieldshield-real-input` with a `font-family` override will reintroduce cursor drift. See the **Design-system font integration** note under [Known limitations](#design-system-font-integration) for the architectural reason.

FieldShield also locks several other inheritable CSS properties on its internal layers to prevent consumer styles from silently cascading in and breaking cursor alignment:

| Locked property | Why |
|---|---|
| `text-align: start` | `text-align: center` or `right` on a parent shifts visible text but not the cursor position, creating misalignment |
| `text-indent: 0` | A parent `text-indent` pushes the first line of text away from where the cursor starts |
| `text-transform: none` | Changes what the mask layer *displays* asymmetrically (mask shows real characters, real input shows `x`) — visible divergence between layers |
| `font-variant-ligatures: none` | Programming ligatures (e.g. Cascadia Code) could replace character sequences with single glyphs that occupy a different advance width |
| `font-kerning: none` | Defense-in-depth — kerning tables on some monospace fonts can adjust advance widths for specific character pairs |
| `hyphens: none` | Auto-hyphenation inserts break points in the mask layer that the real input does not apply |
| `letter-spacing: 0` | A parent `letter-spacing` value cascading into one layer but not the other would desynchronise cursor position and visible text |
| `word-spacing: 0` | Same reasoning as `letter-spacing` |

**What this means in practice:** setting any of these properties on a parent element will not cascade into FieldShield fields. If you intentionally want to override one of these values — for example, to right-align a currency field — target the FieldShield class directly:

```css
/* ✅ works — direct class targeting */
.my-form .fieldshield-mask-layer {
  text-align: right;
}

/* ❌ does not cascade in — blocked by the lockdown */
.my-form {
  text-align: right;
}
```

**Design-system font integration** — FieldShield fields currently render in monospace at all times, which may look out of place in a proportional-font design system. We are exploring options for a future release.

### No `id` prop override

FieldShieldInput generates its own stable `id` via React's `useId()` hook to prevent collisions when multiple instances share a page. You cannot set a custom `id` on the underlying input element. If you need to target the input externally (e.g. for testing selectors), use `aria-label` or the container's `className` prop instead.

### `onCopy` and `onCut` props not forwarded

FieldShieldInput intercepts `copy` and `cut` events internally to implement clipboard masking. Consumer-provided `onCopy` and `onCut` props are not forwarded — they would silently do nothing. Use `onSensitiveCopyAttempt` instead, which fires after the masking has been applied and the clipboard has been written.

### Cross-field sensitive data combination

FieldShield detects sensitive patterns within a single field. It does not detect combinations across fields — for example, a first name in one field and an SSN in another that together constitute a HIPAA minimum necessary data set. Cross-field combination detection requires application-level logic. Use `onChange` to receive findings from each field and implement your own combination rules.

```tsx
// Example: detect SSN in any field on the form
const [formHasSensitiveData, setFormHasSensitiveData] = useState(false);

<FieldShieldInput
  label="Notes"
  onChange={(_, findings) => {
    if (findings.includes("SSN")) setFormHasSensitiveData(true);
  }}
/>;
```

### Names, addresses, and unstructured PHI

FieldShield detects structured sensitive data — values with a recognisable format like SSNs, credit card numbers, and API keys. It does not detect unstructured PHI such as:

- Patient names (`"John Smith"`)
- Street addresses (`"123 Main Street, Boston MA"`)
- Facility names, physician names, employer names
- Free-text clinical descriptions

These cannot be detected reliably with regex — they require NLP-based Named Entity Recognition (NER). Regex cannot distinguish `"John Smith"` (a patient name) from a company name or product name without semantic context.

**What this means for HIPAA deployments:** HIPAA's Safe Harbor de-identification method lists 18 identifier categories that must be removed or replaced. FieldShield covers several — SSN, EMAIL, PHONE, DATE_OF_BIRTH, NPI, DEA — but does not cover names, geographic data below state level, or device identifiers. FieldShield is a defence-in-depth control for structured identifiers — it does not constitute complete HIPAA de-identification on its own.

Applications handling free-text clinical notes should implement server-side NER-based PHI detection in addition to FieldShield's client-side structured pattern detection.

### PHI context-dependency

Some identifiers that appear individually non-sensitive become PHI when combined with other data in the same field. Two examples from FieldShield's pattern set:

**NPI numbers** are publicly searchable via the CMS NPPES registry — a provider's NPI alone is not sensitive. But `"Patient referred to NPI 1234567893 for oncology follow-up"` is a PHI-containing clinical note. FieldShield detects the NPI as a signal that the field likely contains a PHI combination.

**SWIFT/BIC codes** identify banks, not individuals. But a field containing `"Wire to DEUTDEDBBER account DE89370400440532013000"` is a sensitive financial record. FieldShield detects the SWIFT code as a signal that the field likely contains a wire transfer instruction.

The library's philosophy is that false negatives are worse than false positives in a security context — detecting a non-sensitive identifier that appears in a sensitive context is preferable to missing a sensitive combination entirely.

## Versioning and pattern updates

FieldShield follows semantic versioning:

- **Patch** (`1.0.x`) — bug fixes, false positive/negative corrections to existing patterns
- **Minor** (`1.x.0`) — new patterns, new props, new features — backwards compatible
- **Major** (`x.0.0`) — breaking API changes

**Pattern updates are minor releases, not patches.** A new pattern could start flagging content in a field that was previously clean, which affects application behavior. Treat pattern updates as you would any minor dependency upgrade — review the CHANGELOG before updating.

**Pinning patterns** — if your application requires a frozen pattern set (e.g. for a compliance audit that was performed against a specific version), pin your FieldShield version explicitly:

```json
"dependencies": {
  "fieldshield": "1.0.4"
}
```

See [CHANGELOG.md](./CHANGELOG.md) for a full history of pattern changes and API updates.

---

## TypeScript

All types are exported from the package root:

```ts
import type {
  FieldShieldHandle,
  FieldShieldInputProps,
  SensitiveClipboardEvent,
  CustomPattern,
} from "fieldshield";

import type {
  SecurityEvent,
  SecurityEventType,
  UseSecurityLogOptions,
  UseSecurityLogReturn,
} from "fieldshield";

import type { FieldShieldRefMap, SecureValues } from "fieldshield";
```

FieldShield is written in strict TypeScript. All public APIs are fully typed with no `any`.

---

## Compliance notes

### HIPAA

FieldShield provides technical safeguards relevant to the HIPAA Security Rule (45 CFR § 164.312):

- **Access controls** — `input.value` holds only scrambled characters, and the full value is returned by `getSecureValue()`. Text that matches no pattern remains readable in the visible overlay
- **Audit controls** — `useSecurityLog` provides structured, timestamped records of clipboard operations, form submissions, and memory purges
- **Transmission security** — values never travel over `postMessage` broadcast channels; `MessageChannel` is point-to-point

FieldShield is a technical control, not a compliance attestation. It must be used as part of a broader HIPAA compliance program that includes administrative and physical safeguards.

### PCI-DSS

FieldShield addresses PCI-DSS Requirement 6.4 (protect web-facing applications) by keeping cardholder data out of `input.value`, where browser-based skimmers commonly read it. As with any pattern, the digits are visible in the overlay while the number is being typed, until the full pattern matches. The `CREDIT_CARD` pattern covers Visa, Mastercard, and Amex in all common formats.

### SOC 2

The `PURGE` mechanism provides demonstrable evidence of data disposal. The `useSecurityLog` hook provides an audit trail that can be shipped to a backend logging service for SOC 2 Type II evidence collection.

---

## License

MIT
