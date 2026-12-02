import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export function observeChild(child: ChildProcess, label: string) {
  let failure: Error | undefined;
  child.on('error', cause => {
    failure ??= new Error(`${label} process error: ${cause.message}`, { cause });
  });
  // Node emits close even when spawn fails and no exit event is emitted.
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  return {
    closed,
    checkError() {
      if (failure) throw failure;
    },
  };
}

export function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

export async function withinFixtureDeadline<T>(work: Promise<T>, label: string, timeoutMs = 10_000): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(timeoutMs, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`Timed out waiting for ${label}`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}
