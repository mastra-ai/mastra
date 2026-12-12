import { rpcError, unavailableReason } from '../host/rpc-client.js';

/** The typed `unavailable` reason of a failed call, else its message. */
export function failureDetail(error: unknown): string | undefined {
  return unavailableReason(error) || rpcError(error).message || undefined;
}

/** `what. detail.`; the server words refusals as `Memory is off. <message>`, so no prefix. */
export function sentences(what: string, detail: string | undefined): string {
  const tail = detail?.trim();
  return tail ? `${what}. ${tail.replace(/\.?$/, '.')}` : `${what}.`;
}

type AttachOutcome =
  | { kind: 'started' }
  /** The call failed, but the refreshed status shows attaching runs, as after a timeout. */
  | { kind: 'running' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'failed'; error: unknown };

interface AttachGuard {
  busy(key: string): boolean;
  /**
   * Sends one `attach` per key at a time and refreshes before it reports. The key stays busy
   * until the refresh brought `status.attach`, which guards from then on. Undefined when busy.
   */
  run(
    key: string,
    start: () => Promise<unknown>,
    refresh: () => Promise<void>,
    running: () => boolean,
  ): Promise<AttachOutcome | undefined>;
}

export function createAttachGuard(changed: () => void = () => {}): AttachGuard {
  const inFlight = new Set<string>();
  const set = (key: string, on: boolean) => {
    if (on) inFlight.add(key);
    else inFlight.delete(key);
    changed();
  };
  return {
    busy: key => inFlight.has(key),
    async run(key, start, refresh, running) {
      if (inFlight.has(key)) return undefined;
      set(key, true);
      let failed: { error: unknown } | undefined;
      try {
        try {
          await start();
        } catch (error) {
          failed = { error };
        }
        await refresh();
      } finally {
        set(key, false);
      }
      if (failed === undefined) return { kind: 'started' };
      if (running()) return { kind: 'running' };
      const reason = unavailableReason(failed.error);
      return reason === undefined ? { kind: 'failed', error: failed.error } : { kind: 'unavailable', reason };
    },
  };
}
