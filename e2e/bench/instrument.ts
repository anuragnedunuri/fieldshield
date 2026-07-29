/**
 * @file instrument.ts
 * @description In-page instrumentation for measuring FieldShield's per-keystroke
 * Worker `postMessage` round-trip latency.
 *
 * Installed via `page.addInitScript()` so it runs BEFORE any application script,
 * which lets it replace `window.Worker` before `useFieldShield` constructs one.
 *
 * ─── What is measured, and the attribution problem ──────────────────────────
 *
 * The obvious metric — "time from postMessage to reply" — is NOT a clean measure
 * of IPC cost, and reporting it as one would be wrong.
 *
 * `t0` is taken inside `postMessage`, which FieldShield calls synchronously from
 * `handleChange` -> `commitRealValue` -> `processText`. That is *mid-task*: the
 * main thread is still executing the input-event task and has not yet done its
 * DOM writes, style recalc, layout or paint. The worker's reply is delivered as
 * a task, so it cannot run until the main thread finishes the current task and
 * everything queued ahead of it. A reply that is ready in 0.3ms still waits for
 * the frame if the main thread is mid-render.
 *
 * So the naive number is `IPC + regex scan + main-thread availability delay`,
 * and under fast typing the third term dominates and quantises to the display
 * refresh period. To report honestly, this harness captures three series:
 *
 *   rtt       t0 -> UPDATE handler entry. The total the user actually waits.
 *   pingDelay t0 -> delivery of a zero-work MessagePort message posted at the
 *                   same instant. Main-thread availability delay with no remote
 *                   work in it at all. The control for `rtt`.
 *   idleRtt   a separate control phase (`probeIdle`): PROCESS posted directly to
 *             the worker from an idle main thread, generously spaced, with no
 *             keystroke and no concurrent React work. Isolates IPC + scan cost.
 *
 * `rtt - pingDelay` estimates the worker-side + transport contribution on the
 * keystroke path; `idleRtt` measures it directly under ideal conditions. Only
 * `idleRtt` may fairly be called "postMessage round-trip cost". `rtt` is the
 * user-perceived figure and must be labelled as such.
 *
 * Caveat, stated because it matters: MessagePort and Worker message tasks are
 * not guaranteed to share a task queue or priority in Chromium, so `pingDelay`
 * is a close approximation of main-thread availability, not an exact one.
 *
 * Two further timestamps track what the user sees:
 *   t2  MutationObserver on the field's own `.fieldshield-mask-layer` — the DOM
 *       commit of the visible text. The mask layer is what the user reads; the
 *       real <input> is `color: transparent`.
 *   t3  the following `requestAnimationFrame` — frame assembled, about to paint.
 *
 * ─── Correlation ─────────────────────────────────────────────────────────────
 *
 * PROCESS messages carry no correlation id, so requests are matched to replies
 * by FIFO per worker. This is sound because a dedicated Worker processes its
 * message queue strictly in order and emits exactly one UPDATE per PROCESS.
 * Each Worker instance gets its own queue, which matters because the demo app
 * mounts five FieldShieldInput components and therefore five Workers.
 *
 * CONFIG produces no reply and is never enqueued. PURGE replies with `PURGED`,
 * which is ignored rather than dequeued, so it cannot shift the queue.
 *
 * Every PROCESS is enqueued regardless of whether a measurement run is active;
 * samples are tagged with the current label and filtered at analysis time.
 * Enqueuing conditionally would desynchronise the FIFO queue.
 */

/** One measured keystroke. All times are page-local `performance.now()` ms. */
export interface LatencySample {
  /** Monotonic sample index in capture order. */
  id: number;
  /** Per-request sequence number, used to join the availability ping. */
  seq: number;
  /** Which Worker instance served this sample (1-based construction order). */
  worker: number;
  /** Run label set via `__fsBench.setLabel()` — encodes field + cadence. */
  label: string;
  /** Length of the text sent to the worker for this keystroke. */
  textLen: number;

  t0: number;
  t1: number;
  t2: number | null;
  t3: number | null;

  /** t1 - t0 — total wait on the keystroke path. NOT pure IPC. */
  rtt: number;
  /**
   * Delivery delay of a zero-work MessagePort message posted at t0. Estimates
   * how much of `rtt` is main-thread unavailability rather than worker cost.
   */
  pingDelay: number | null;
  /** t2 - t0 — keystroke to DOM commit of the visible mask layer. */
  toDom: number | null;
  /** t3 - t0 — keystroke to frame ready for paint. */
  toFrame: number | null;
  /**
   * True when React coalesced this update with a later one, so the mask layer
   * never independently displayed this keystroke's masked value. `toDom` is
   * left null for these rather than being credited with a later commit's time.
   */
  domCoalesced: boolean;
}

export interface BenchCounters {
  workers: number;
  posted: number;
  replied: number;
  orphanUpdates: number;
  /** Number of real mask-layer DOM commits observed. */
  domCommits: number;
  /** Samples that received their own distinct DOM commit. */
  domAttributed: number;
  /** Samples superseded by a later render before ever being committed. */
  domCoalesced: number;
  /** Samples whose availability ping was delivered and recorded. */
  pingsResolved: number;
  /** Median inter-frame interval, measured in-page from rAF deltas. */
  framePeriodMs: number;
  /** Mask layers successfully mapped to a worker id. */
  mappedLayers: number;
  /**
   * Construction-index offset of the live worker set. Non-zero means workers
   * were constructed and discarded before the live set — StrictMode in a
   * development build does this.
   */
  workerIdOffset: number;
}

export interface BenchApi {
  setLabel(label: string): void;
  attach(): Promise<number>;
  /**
   * Control phase: post PROCESS directly to each standard-mode worker from an
   * idle main thread. No keystroke, no concurrent React work, generously
   * spaced. Isolates true IPC + regex cost from main-thread scheduling.
   */
  probeIdle(texts: string[], spacingMs: number): Promise<void>;
  dump(): LatencySample[];
  counters(): BenchCounters;
}

/**
 * The function handed to `page.addInitScript()`. It is serialised to source and
 * evaluated in a fresh page context, so it may not close over anything.
 */
export function installInstrumentation(): void {
  const OrigWorker = window.Worker;
  const desc = Object.getOwnPropertyDescriptor(
    OrigWorker.prototype,
    "onmessage",
  );
  if (!desc || !desc.set || !desc.get) {
    throw new Error("[bench] Worker.prototype.onmessage accessor not found");
  }
  const nativeSet = desc.set;
  const nativeGet = desc.get;

  interface Pending {
    seq: number;
    t0: number;
    label: string;
    textLen: number;
  }

  const samples: LatencySample[] = [];
  const pending = new Map<number, Pending[]>();
  const workers: Worker[] = [];
  /** Per-mask-layer queues of samples awaiting their own DOM commit. */
  const awaitingDom = new Map<Element, LatencySample[]>();
  /** Worker id -> the mask layer element of the field it drives. */
  const workerLayer = new Map<number, Element>();

  const state = {
    label: "",
    workers: 0,
    posted: 0,
    replied: 0,
    orphanUpdates: 0,
    domCommits: 0,
    domAttributed: 0,
    domCoalescedCount: 0,
    pingsResolved: 0,
    framePeriodMs: NaN,
    nextId: 0,
    nextSeq: 0,
    /** Construction-index offset of the live worker set (see `attach`). */
    workerIdOffset: 0,
  };

  // ── Main-thread availability probe ────────────────────────────────────────
  //
  // A single persistent MessageChannel. At each PROCESS send we post that
  // request's sequence number on port2; port1's handler timestamps delivery.
  // The message carries no payload work and crosses no thread, so its delivery
  // delay approximates pure main-thread availability — the term that must be
  // separated out before `rtt` can be discussed as IPC cost.
  //
  // The ping may be delivered either before or after the worker's reply, so
  // both orders are handled: the ping handler writes into the sample if it
  // already exists, otherwise it parks the value for sample creation to pick up.
  const pingChannel = new MessageChannel();
  const pingT0 = new Map<number, number>();
  const pingResult = new Map<number, number>();
  const sampleBySeq = new Map<number, LatencySample>();

  pingChannel.port1.onmessage = (ev: MessageEvent) => {
    const now = performance.now();
    const seq = ev.data as number;
    const t0 = pingT0.get(seq);
    if (t0 === undefined) return;
    pingT0.delete(seq);
    const delay = now - t0;
    const existing = sampleBySeq.get(seq);
    if (existing) {
      existing.pingDelay = delay;
      sampleBySeq.delete(seq);
    } else {
      pingResult.set(seq, delay);
    }
    state.pingsResolved++;
  };
  pingChannel.port1.start();

  // ── DOM commit observation ────────────────────────────────────────────────
  //
  // One observer, but the callback resolves each MutationRecord to its owning
  // mask layer and drains ONLY that layer's queue. A single flat queue would
  // let a clear-induced mutation in one field stamp a commit time onto a
  // pending sample from a different field.
  //
  // Within a field, React commits only the LATEST masked value when several
  // updates land in one render. Earlier samples in that queue were never
  // independently displayed, so they are marked `domCoalesced` and their
  // `toDom` is left null rather than credited with a later commit's time.
  const observer = new MutationObserver((records) => {
    const now = performance.now();
    const touched = new Set<Element>();
    for (const r of records) {
      let node: Node | null = r.target;
      while (node && node.nodeType !== 1) node = node.parentNode;
      let el = node as Element | null;
      while (el && !el.classList?.contains("fieldshield-mask-layer")) {
        el = el.parentElement;
      }
      if (el) touched.add(el);
    }
    for (const el of touched) {
      const queue = awaitingDom.get(el);
      if (!queue || queue.length === 0) continue;
      state.domCommits++;
      const committed = queue.pop() as LatencySample;
      committed.t2 = now;
      committed.toDom = now - committed.t0;
      state.domAttributed++;
      for (const superseded of queue) {
        superseded.domCoalesced = true;
        state.domCoalescedCount++;
      }
      queue.length = 0;
    }
  });

  /**
   * Median inter-frame interval, measured rather than assumed.
   *
   * Bounded by a wall-clock deadline as well as a frame count. Under the Vite
   * dev server the page can go long enough without painting that the requested
   * number of frames never arrives, and an unbounded wait would either hang the
   * run or resolve with an empty delta list (producing NaN and failing a later
   * assertion for a reason unrelated to what is being measured). On timeout this
   * resolves with whatever deltas were collected, or NaN if there were none, and
   * the caller records that honestly rather than substituting a nominal value.
   */
  function measureFramePeriod(frames: number, timeoutMs = 5000): Promise<number> {
    return new Promise((resolve) => {
      const times: number[] = [];
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        const deltas: number[] = [];
        for (let i = 1; i < times.length; i++) {
          deltas.push(times[i] - times[i - 1]);
        }
        if (deltas.length === 0) {
          resolve(NaN);
          return;
        }
        deltas.sort((a, b) => a - b);
        resolve(deltas[Math.floor(deltas.length / 2)]);
      };

      const deadline = setTimeout(finish, timeoutMs);
      const tick = (t: number) => {
        times.push(t);
        if (times.length <= frames && !settled) {
          requestAnimationFrame(tick);
        } else {
          clearTimeout(deadline);
          finish();
        }
      };
      requestAnimationFrame(tick);
    });
  }

  async function attach(): Promise<number> {
    // Map each LIVE worker id to the mask layer of the field it drives.
    //
    // Workers are constructed in component mount order, which is the same DOM
    // order as `.fieldshield-container`. a11y-mode fields construct a worker
    // but render no mask layer, so containers are walked in order and the
    // worker index advances for every container while the layer map is only
    // populated for those that actually have a mask layer.
    //
    // The offset matters: under React StrictMode in a development build, every
    // effect is mounted, cleaned up and re-mounted, so `useFieldShield` creates
    // one Worker per component, TERMINATES it, and creates a second. With five
    // components that is ten constructions, of which only the last five are
    // live. Mapping from construction index 1 would address the terminated set,
    // whose postMessage silently does nothing — which is exactly what the
    // request/reply integrity assertion caught. Anchoring to the END of the
    // construction list is correct in both dev and production.
    const containers = Array.from(
      document.querySelectorAll(".fieldshield-container"),
    );
    const offset = state.workers - containers.length;
    if (offset < 0) {
      throw new Error(
        `[bench] ${state.workers} workers for ${containers.length} containers — cannot map`,
      );
    }
    state.workerIdOffset = offset;

    let mapped = 0;
    containers.forEach((c, i) => {
      const layer = c.querySelector(".fieldshield-mask-layer");
      if (!layer) return;
      workerLayer.set(offset + i + 1, layer);
      awaitingDom.set(layer, []);
      observer.observe(layer, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      mapped++;
    });

    state.framePeriodMs = await measureFramePeriod(120);
    return mapped;
  }

  // ── Worker subclass ───────────────────────────────────────────────────────
  class InstrumentedWorker extends OrigWorker {
    constructor(scriptURL: string | URL, options?: WorkerOptions) {
      super(scriptURL, options);

      const workerId = ++state.workers;
      pending.set(workerId, []);
      workers.push(this);

      // Wrap postMessage on the instance. `processText()` calls this on the
      // keystroke path, so t0 is captured as close to the send as possible.
      const nativePost = OrigWorker.prototype.postMessage.bind(this);
      Object.defineProperty(this, "postMessage", {
        configurable: true,
        writable: true,
        value: (msg: unknown, ...rest: unknown[]) => {
          const m = msg as { type?: string; payload?: { text?: string } };
          if (m && m.type === "PROCESS") {
            const seq = state.nextSeq++;
            const t0 = performance.now();
            state.posted++;
            pending.get(workerId)!.push({
              seq,
              t0,
              label: state.label,
              textLen: m.payload?.text?.length ?? 0,
            });
            const result = (nativePost as (...a: unknown[]) => unknown)(
              msg,
              ...rest,
            );
            // Posted immediately after the worker send, from the same task, so
            // both are queued against the same main-thread availability.
            pingT0.set(seq, t0);
            pingChannel.port2.postMessage(seq);
            return result;
          }
          return (nativePost as (...a: unknown[]) => unknown)(msg, ...rest);
        },
      });

      // Wrap the onmessage setter so the reply is timestamped before the
      // application's handler (and therefore before any React work) runs.
      Object.defineProperty(this, "onmessage", {
        configurable: true,
        enumerable: true,
        get: () => nativeGet.call(this),
        set: (fn: ((ev: MessageEvent) => unknown) | null) => {
          if (typeof fn !== "function") {
            nativeSet.call(this, fn);
            return;
          }
          const wrapped = (ev: MessageEvent) => {
            // FIRST statement. Reading `ev.data` triggers lazy structured-clone
            // deserialisation of the reply, so timestamping after that read
            // would silently exclude inbound deserialisation from the measured
            // round trip.
            const t1 = performance.now();
            const data = ev.data as { type?: string } | null;
            if (data && data.type === "UPDATE") {
              const queue = pending.get(workerId)!;
              const req = queue.shift();
              if (req) {
                state.replied++;
                const parked = pingResult.get(req.seq);
                const sample: LatencySample = {
                  id: state.nextId++,
                  seq: req.seq,
                  worker: workerId,
                  label: req.label,
                  textLen: req.textLen,
                  t0: req.t0,
                  t1,
                  t2: null,
                  t3: null,
                  rtt: t1 - req.t0,
                  pingDelay: parked === undefined ? null : parked,
                  toDom: null,
                  toFrame: null,
                  domCoalesced: false,
                };
                if (parked === undefined) sampleBySeq.set(req.seq, sample);
                else pingResult.delete(req.seq);
                samples.push(sample);

                const layer = workerLayer.get(workerId);
                if (layer) awaitingDom.get(layer)?.push(sample);

                requestAnimationFrame(() => {
                  sample.t3 = performance.now();
                  sample.toFrame = sample.t3 - sample.t0;
                });
              } else {
                // UPDATE with nothing outstanding — should not happen; counted
                // so the run can be invalidated rather than silently skewed.
                state.orphanUpdates++;
              }
            }
            return fn.call(this, ev);
          };
          nativeSet.call(this, wrapped);
        },
      });
    }
  }

  window.Worker = InstrumentedWorker as unknown as typeof Worker;

  const api: BenchApi = {
    setLabel: (label: string) => {
      state.label = label;
    },
    attach,
    probeIdle: async (texts: string[], spacingMs: number) => {
      for (const text of texts) {
        for (let i = 0; i < workers.length; i++) {
          if (!workerLayer.has(i + 1)) continue; // skip a11y-mode workers
          state.label = `__probe/${text.length}`;
          workers[i].postMessage({ type: "PROCESS", payload: { text } });
          await new Promise((r) => setTimeout(r, spacingMs));
        }
      }
    },
    dump: () => samples,
    counters: () => ({
      workers: state.workers,
      posted: state.posted,
      replied: state.replied,
      orphanUpdates: state.orphanUpdates,
      domCommits: state.domCommits,
      domAttributed: state.domAttributed,
      domCoalesced: state.domCoalescedCount,
      pingsResolved: state.pingsResolved,
      framePeriodMs: state.framePeriodMs,
      mappedLayers: workerLayer.size,
      workerIdOffset: state.workerIdOffset,
    }),
  };

  (window as unknown as { __fsBench: BenchApi }).__fsBench = api;
}
