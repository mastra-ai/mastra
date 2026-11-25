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

export async function withinFixtureDeadline<T>(work: Promise<T>, label: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(10_000, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`Timed out waiting for ${label}`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}
