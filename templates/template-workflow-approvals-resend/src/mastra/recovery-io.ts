import { AsyncLocalStorage } from 'node:async_hooks';

export class RecoveryIOError extends Error {}

const scope = new AsyncLocalStorage<RecoveryIO>();
type RecoveryOperation = 'read' | 'write' | 'handoff';

/** A deadline applies to one I/O operation. A slow batch of healthy approvals can still finish. */
export class RecoveryIO {
  private readonly stalledReads = new Set<Promise<unknown>>();
  private readonly stalledWrites = new Set<Promise<unknown>>();
  private readonly handoffs = new Set<Promise<unknown>>();
  private readonly timeoutMs: number;

  constructor(timeoutMs = 30_000) {
    this.timeoutMs = timeoutMs;
  }

  get unsettled(): boolean {
    return this.stalledReads.size + this.stalledWrites.size + this.handoffs.size > 0;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.stalledReads, ...this.stalledWrites, ...this.handoffs]);
  }

  run<T>(pass: () => Promise<T>): Promise<T> {
    return scope.run(this, pass);
  }

  async wait<T>(kind: RecoveryOperation, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (kind === 'write' && this.stalledWrites.size)
      throw new RecoveryIOError('Previous approval storage write is unsettled');
    if (kind === 'read' && this.stalledReads.size >= 4) throw new RecoveryIOError('Approval storage reads are stalled');
    const controller = new AbortController();
    const operation = start(controller.signal);
    if (kind === 'handoff') {
      this.handoffs.add(operation);
      const release = () => this.handoffs.delete(operation);
      void operation.then(release, release);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // A driver may already be committing. Keep ownership until it actually settles.
            if (kind !== 'handoff') {
              const pending = kind === 'write' ? this.stalledWrites : this.stalledReads;
              pending.add(operation);
              const release = () => pending.delete(operation);
              void operation.then(release, release);
            }
            controller.abort(new RecoveryIOError('Approval recovery I/O timed out'));
            reject(controller.signal.reason);
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Interactive calls retain the caller's normal storage lifecycle. */
export function recoveryIO<T>(kind: RecoveryOperation, start: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  const io = scope.getStore();
  return io ? io.wait(kind, start) : start();
}
