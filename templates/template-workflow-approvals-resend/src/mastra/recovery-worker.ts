import { MastraWorker, type WorkerStopOptions } from '@mastra/core/worker';

/** Stable Mastra worker registration name for approval reconciliation. */
export const RECOVERY_WORKER_NAME = 'approval-reconciliation';

/** Safe lifecycle counters without workflow payloads or approval credentials. */
export interface RecoveryWorkerState {
  /** Whether scheduling is enabled. */
  running: boolean;
  /** Whether one reconciliation pass is unsettled. */
  inFlight: boolean;
  /** Number of transitions from stopped to running. */
  starts: number;
  /** Number of reconciliation passes started. */
  passes: number;
  /** Number of passes that failed native recovery. */
  failures: number;
}

/** Owns scheduling only. Mastra retains native recovery, leases and run fencing. */
export class RecoveryWorker extends MastraWorker {
  readonly name = RECOVERY_WORKER_NAME;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private starts = 0;
  private passes = 0;
  private failures = 0;
  private readonly intervalMs: number;
  private readonly reconcileApprovals?: () => Promise<void>;

  /** @param intervalMs Positive delay between settled passes in milliseconds. Defaults to one second. */
  constructor(intervalMs = 1_000, reconcileApprovals?: () => Promise<void>) {
    super();
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new Error('Recovery interval must be positive');
    }
    this.intervalMs = intervalMs;
    this.reconcileApprovals = reconcileApprovals;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get state(): RecoveryWorkerState {
    return {
      running: this.running,
      inFlight: this.inFlight !== undefined,
      starts: this.starts,
      passes: this.passes,
      failures: this.failures,
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    if (!this.mastra || !this.deps) throw new Error('Recovery worker is not initialized');
    this.running = true;
    this.starts += 1;
    this.log('started');
    void this.reconcile();
  }

  /** Joins an active pass and schedules the next tick only after it settles. */
  async reconcile(): Promise<void> {
    if (!this.running) return;
    if (this.inFlight) return this.inFlight;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;

    this.inFlight = Promise.resolve()
      .then(async () => {
        this.passes += 1;
        this.log('pass-started', true);
        await this.mastra!.restartAllActiveWorkflowRuns();
        await this.reconcileApprovals?.();
        this.log('pass-completed', true);
      })
      .catch(() => {
        this.failures += 1;
        // Never log SDK errors, snapshots, approval references or database URLs.
        this.deps!.logger.warn('Approval recovery lifecycle', {
          event: 'pass-failed',
          category: 'native-recovery-failed',
          pass: this.passes,
        });
      })
      .finally(() => {
        this.inFlight = undefined;
        if (this.running) {
          this.timer = setTimeout(() => void this.reconcile(), this.intervalMs);
          this.timer.unref();
        }
      });
    return this.inFlight;
  }

  /**
   * Stops scheduling and waits for an active pass within the configured drain deadline.
   * @param options Mastra worker shutdown options.
   * @param options.drainTimeout Maximum milliseconds to await the active pass. Defaults to five seconds.
   */
  async stop({ drainTimeout = 5_000 }: WorkerStopOptions = {}): Promise<void> {
    if (!this.running && !this.inFlight) return;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;

    const active = this.inFlight;
    if (active) {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          active,
          new Promise<void>(resolve => {
            deadline = setTimeout(resolve, Math.max(0, drainTimeout));
          }),
        ]);
      } finally {
        if (deadline) clearTimeout(deadline);
      }
    }
    this.log('stopped');
  }

  private log(event: string, debug = false): void {
    const fields = {
      event,
      starts: this.starts,
      pass: this.passes,
    };
    if (debug) this.deps?.logger.debug('Approval recovery lifecycle', fields);
    else this.deps?.logger.info('Approval recovery lifecycle', fields);
  }
}
