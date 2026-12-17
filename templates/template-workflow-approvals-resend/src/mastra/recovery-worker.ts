import { MastraWorker, type WorkerStopOptions } from '@mastra/core/worker';
import { RecoveryIO } from './recovery-io.ts';

/** Stable Mastra worker registration name for approval reconciliation. */
export const RECOVERY_WORKER_NAME = 'approval-reconciliation';
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_PENDING_NATIVE_SWEEPS = 2;

/** Safe lifecycle counters without workflow payloads or approval credentials. */
export interface RecoveryWorkerState {
  /** Whether scheduling is enabled. */
  running: boolean;
  /** Whether native recovery or approval reconciliation is unsettled. */
  inFlight: boolean;
  /** Number of transitions from stopped to running. */
  starts: number;
  /** Number of reconciliation passes started. */
  passes: number;
  /** Number of failed native recovery sweeps and approval reconciliation passes. */
  failures: number;
}

/** Owns scheduling only. Mastra retains native recovery, leases and run fencing. */
export class RecoveryWorker extends MastraWorker {
  readonly name = RECOVERY_WORKER_NAME;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private nativeTimer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;
  private notificationFlight?: Promise<void>;
  private readonly notificationIO = new RecoveryIO();
  private readonly nativeSweeps = new Set<Promise<void>>();
  private starts = 0;
  private passes = 0;
  private failures = 0;
  private readonly intervalMs: number;
  private readonly io = new RecoveryIO();
  private readonly reconcileApprovals?: () => Promise<void>;

  /** @param intervalMs Positive delay between settled passes in milliseconds. Defaults to one second. */
  constructor(intervalMs = 1_000, reconcileApprovals?: () => Promise<void>) {
    super();
    if (!Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs > MAX_TIMER_DELAY_MS) {
      throw new Error(`Recovery interval must be positive and at most ${MAX_TIMER_DELAY_MS} ms`);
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
      inFlight:
        this.inFlight !== undefined ||
        this.notificationFlight !== undefined ||
        this.nativeSweeps.size > 0 ||
        this.io.unsettled ||
        this.notificationIO.unsettled,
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
    this.sweepNative();
    this.nativeTimer = setInterval(() => this.sweepNative(), this.intervalMs);
    this.nativeTimer.unref();
  }

  /** Joins an active pass and schedules the next tick only after it settles. */
  async reconcile(): Promise<void> {
    if (!this.running) return;
    if (this.inFlight) return this.inFlight;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;

    this.inFlight = Promise.resolve()
      .then(async () => {
        if (!this.running) return;
        this.passes++;
        this.log('pass-started', true);
        if (this.reconcileApprovals) await this.io.run(this.reconcileApprovals);
        this.log('pass-completed', true);
      })
      .catch(() => this.recordFailure('approval-reconciliation-failed', this.passes))
      .finally(() => {
        this.inFlight = undefined;
        if (this.running) {
          this.timer = setTimeout(() => void this.reconcile(), this.intervalMs);
          this.timer.unref();
        }
      });
    return this.inFlight;
  }

  /** Starts one email pass independently of decision dispatch. */
  reconcileNotifications(pass: () => Promise<void>): void {
    if (!this.running || this.notificationFlight) return;
    const passNumber = this.passes;
    this.notificationFlight = this.notificationIO
      .run(pass)
      .catch(() => this.recordFailure('notification-reconciliation-failed', passNumber))
      .finally(() => {
        this.notificationFlight = undefined;
      });
  }

  /**
   * Stops scheduling and waits for active recovery and reconciliation within the configured drain deadline.
   * @param options Mastra worker shutdown options.
   * @param options.drainTimeout Maximum milliseconds to await active work. Defaults to five seconds.
   */
  async stop({ drainTimeout = 5_000 }: WorkerStopOptions = {}): Promise<void> {
    if (!this.running && !this.state.inFlight) return;
    this.running = false;
    clearInterval(this.nativeTimer);
    this.nativeTimer = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;

    if (this.state.inFlight) {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all([this.inFlight, this.notificationFlight, ...this.nativeSweeps]).then(() =>
            Promise.all([this.io.drain(), this.notificationIO.drain()]),
          ),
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

  private sweepNative(): void {
    if (this.nativeSweeps.size >= MAX_PENDING_NATIVE_SWEEPS) return;
    const pass = this.passes;
    const sweep = Promise.resolve()
      .then(() => (this.running ? this.mastra!.restartAllActiveWorkflowRuns() : undefined))
      .catch(() => this.recordFailure('native-recovery-failed', pass))
      .finally(() => this.nativeSweeps.delete(sweep));
    this.nativeSweeps.add(sweep);
  }

  private recordFailure(category: string, pass: number): void {
    this.failures += 1;
    // Keep lifecycle diagnostics free of raw SDK errors and persisted payloads.
    this.deps!.logger.warn('Approval recovery lifecycle', { event: 'pass-failed', category, pass });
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
