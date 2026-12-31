type CleanupTimer = ReturnType<typeof setTimeout>;

interface SegmentStreamParts<TOutput extends object> {
  output: TOutput;
  cleanup: () => void;
}

/**
 * The stream a segment's cleanup closes. Held weakly once the segment settles, so a pending cleanup timer does not
 * keep the finished output in memory. Closures that outlive the segment must reach the output only through this:
 * closures created in one scope share everything any of them captures.
 */
export class SegmentStream<TOutput extends object> {
  #held: SegmentStreamParts<TOutput> | undefined;
  #output: WeakRef<TOutput> | undefined;
  #cleanup: WeakRef<() => void> | undefined;
  #settled = false;

  set(output: TOutput, cleanup: () => void): void {
    this.#output = new WeakRef(output);
    this.#cleanup = new WeakRef(cleanup);
    if (!this.#settled) this.#held = { output, cleanup };
  }

  get output(): TOutput | undefined {
    return this.#output?.deref();
  }

  cleanup(): void {
    this.#cleanup?.deref()?.();
  }

  settle(): void {
    this.#settled = true;
    this.#held = undefined;
  }
}

/**
 * Release of the state a durable run segment (stream, resume, recover,
 * generate, observe) holds, run at most once: either by the auto-cleanup timer
 * armed when the stream settles or by the caller's explicit cleanup().
 */
export interface RunCleanup {
  /** Whether the segment's state has been released. */
  readonly done: boolean;
  /** Cancel a pending timer and release now, unless already released. */
  run(): void;
  /** Arm the auto-cleanup timer, unless one is armed or already released. */
  schedule(): void;
}

export interface CreateRunCleanupOptions {
  /** Arms the timer, e.g. the stream bus's cleanup timeout. `undefined` disables it. */
  scheduleTimer: (cleanup: () => void) => CleanupTimer | undefined;
  /** Releases the segment's state. Marked released only once it returns. */
  release: () => void;
  /** What the timer releases when it differs from {@link release}. */
  releaseOnTimer?: () => void;
  /** The segment's stream, held weakly from the time the timer is armed. */
  stream?: SegmentStream<object>;
}

export function createRunCleanup({
  scheduleTimer,
  release,
  releaseOnTimer,
  stream,
}: CreateRunCleanupOptions): RunCleanup {
  let done = false;
  let timer: CleanupTimer | null = null;

  const run = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (done) return;
    release();
    done = true;
  };

  const onTimer = releaseOnTimer
    ? () => {
        if (done) return;
        releaseOnTimer();
        done = true;
      }
    : run;

  return {
    get done() {
      return done;
    },
    run,
    schedule() {
      stream?.settle();
      if (timer || done) return;
      timer = scheduleTimer(onTimer) ?? null;
    },
  };
}
