/**
 * @file csp-harness.tsx
 * @description Test fixture for `e2e/csp-worker-blocked.spec.ts`.
 *
 * Mounts three FieldShieldInput fields and exposes the DOCUMENTED submit path —
 * `collectSecureValues(refs)` — on `window.__cspProbe` so a Playwright test can
 * read exactly what it returns for each field under a `worker-src 'none'` CSP.
 *
 * Deliberately differs from the demo app in two ways, both to remove confounds:
 *   - No `<StrictMode>`, so effects mount once and exactly one Worker is
 *     constructed per field (StrictMode would double-mount and double-log).
 *   - No `@vercel/analytics` / `<SpeedInsights />`, so no third-party script
 *     contributes console output that could be mistaken for a library signal.
 *
 * Nothing here modifies the library under test. It only provides a call site.
 */

import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { FieldShieldInput } from "./lib/components/FieldShieldInput";
import type { FieldShieldHandle } from "./lib/components/FieldShieldInput";
import {
  collectSecureValues,
  purgeSecureValues,
} from "./lib/utils/collectSecureValue";
import "./lib/styles/fieldshield.css";

/** Shape returned to the test, mirroring what a real submit handler would see. */
interface ProbeResult {
  /** Did `collectSecureValues` resolve without throwing? */
  resolved: boolean;
  /** The exact object it resolved to, per field. */
  values: Record<string, string> | null;
  /** Per-field character length — distinguishes "" from a whitespace value. */
  lengths: Record<string, number> | null;
  /** Populated only if the call threw or rejected. */
  error: string | null;
}

/**
 * Records every `onWorkerError` invocation. The README and the prop's own
 * docblock both state this callback is NOT called when a CSP blocks worker
 * creation; this array is how the test checks that claim directly.
 */
function recordWorkerError(field: string, e: ErrorEvent): void {
  const w = window as unknown as { __workerErrors: unknown[] };
  w.__workerErrors = w.__workerErrors ?? [];
  w.__workerErrors.push({
    field,
    message: e.message ?? null,
    filename: e.filename ?? null,
    type: e.type ?? null,
  });
}

function Harness() {
  const ssnRef = useRef<FieldShieldHandle>(null);
  const dobRef = useRef<FieldShieldHandle>(null);
  const notesRef = useRef<FieldShieldHandle>(null);
  const [submitted, setSubmitted] = useState<string>("");

  useEffect(() => {
    const refs = { ssn: ssnRef, dob: dobRef, notes: notesRef };

    (
      window as unknown as { __cspProbe: Record<string, unknown> }
    ).__cspProbe = {
      /** Exactly the documented submit path, with no error suppression. */
      submit: async (): Promise<ProbeResult> => {
        try {
          const values = await collectSecureValues(refs);
          const lengths = Object.fromEntries(
            Object.entries(values).map(([k, v]) => [k, v.length]),
          );
          setSubmitted(JSON.stringify(values));
          return { resolved: true, values, lengths, error: null };
        } catch (e) {
          return {
            resolved: false,
            values: null,
            lengths: null,
            error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
          };
        }
      },

      /** Single-field retrieval, to check `getSecureValue` in isolation. */
      getOne: async (field: "ssn" | "dob" | "notes") => {
        const map = { ssn: ssnRef, dob: dobRef, notes: notesRef };
        try {
          const v = await map[field].current?.getSecureValue();
          return { resolved: true, value: v ?? null, error: null };
        } catch (e) {
          return {
            resolved: false,
            value: null,
            error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
          };
        }
      },

      purge: () => purgeSecureValues(refs),
    };
  }, []);

  return (
    <main style={{ padding: 24, fontFamily: "system-ui, sans-serif" }}>
      <h1>FieldShield CSP harness</h1>
      <FieldShieldInput
        ref={ssnRef}
        label="SSN"
        inputMode="numeric"
        onWorkerError={(e) => recordWorkerError("ssn", e)}
      />
      <FieldShieldInput
        ref={dobRef}
        label="Date of Birth"
        onWorkerError={(e) => recordWorkerError("dob", e)}
      />
      <FieldShieldInput
        ref={notesRef}
        label="Clinical Notes"
        type="textarea"
        onWorkerError={(e) => recordWorkerError("notes", e)}
      />
      <pre data-testid="submitted">{submitted}</pre>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
