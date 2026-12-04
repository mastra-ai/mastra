/** Appended to a value cut by a size cap. Clients look for it at the end of a string. */
export const TRUNCATION_MARKER = '… [truncated]';

/** Appended once to the logs when a log cap was hit. */
export const LOG_TRUNCATION_MARKER = '[code mode logs truncated]';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

/** `JSON.stringify` that returns `undefined` instead of throwing (cycles, BigInt). */
export function safeStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/** The JSON size of a value in UTF-8 bytes; 0 for values JSON can't represent. */
export function jsonBytes(value: unknown): number {
  const json = safeStringify(value);
  return json === undefined ? 0 : utf8Length(json);
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  // A cut inside a multi-byte character decodes to U+FFFD; drop it.
  return decoder.decode(bytes.subarray(0, Math.max(0, maxBytes))).replace(/\uFFFD+$/, '');
}

/**
 * A string cut to `maxBytes`, marker included, when it is longer. Empty when not even the marker
 * fits.
 */
export function capString(text: string, maxBytes: number): string {
  if (utf8Length(text) <= maxBytes) return text;
  const room = maxBytes - utf8Length(TRUNCATION_MARKER);
  if (room < 0) return '';
  return `${truncateUtf8(text, room)}${TRUNCATION_MARKER}`;
}

/**
 * A string cut so that its JSON (quotes and escapes included) fits in `maxBytes`, ending in
 * {@link TRUNCATION_MARKER} when cut. `undefined` when not even `""` fits.
 */
export function capJsonString(text: string, maxBytes: number): string | undefined {
  if (jsonBytes(text) <= maxBytes) return text;
  if (maxBytes < 2) return undefined;
  // Escapes make the encoded string longer than its text: shrink by the overshoot until it fits.
  let room = maxBytes - 2;
  for (;;) {
    const cut = capString(text, room);
    const overshoot = jsonBytes(cut) - maxBytes;
    if (overshoot <= 0) return cut;
    room -= overshoot;
  }
}

/**
 * The value itself when its JSON fits in `maxBytes`, otherwise its JSON as a string, cut by
 * {@link capJsonString}. Values JSON can't represent, and any value when not even `""` fits, become
 * `undefined`.
 */
export function capValue(
  value: unknown,
  maxBytes: number,
  json = value === undefined ? undefined : safeStringify(value),
): unknown {
  if (value === undefined || json === undefined) return undefined;
  if (utf8Length(json) <= maxBytes) return value;
  return capJsonString(json, maxBytes);
}

/** Validates a numeric option before anything runs. Counts need at least 1; byte caps accept 0. */
export function assertLimit(value: number | undefined, name: string, minimum: number): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < minimum) {
    const requirement = minimum === 0 ? 'a non-negative integer' : 'a positive integer';
    throw new RangeError(`@mastra/psychoscript option "${name}" must be ${requirement}; received ${String(value)}`);
  }
}

export interface LogState {
  lines: string[];
  truncated: boolean;
}

/**
 * A bounded log buffer. `push` reports whether the line was kept, so the caller streams exactly the
 * lines that end up in the result. Each line costs at least one byte, so a byte cap bounds the count.
 */
export function createLogCollector(
  { maxLogBytes, maxLogLines }: { maxLogBytes: number; maxLogLines: number },
  restored?: LogState,
) {
  const markerBytes = utf8Length(LOG_TRUNCATION_MARKER);
  const kept: Array<{ text: string; bytes: number }> = (restored?.lines ?? []).map(text => ({
    text,
    bytes: Math.max(1, utf8Length(text)),
  }));
  let keptBytes = kept.reduce((sum, entry) => sum + entry.bytes, 0);
  let truncated = restored?.truncated ?? false;

  return {
    /** The buffer as JSON, to carry it across a suspend. */
    state(): LogState {
      return { lines: kept.map(entry => entry.text), truncated };
    },
    /** True once a cap was hit: later lines are dropped, so callers can skip formatting them. */
    get full(): boolean {
      return truncated;
    },
    push(message: string): boolean {
      if (truncated) return false;
      const bytes = Math.max(1, utf8Length(message));
      if (kept.length + 1 > maxLogLines || keptBytes + bytes > maxLogBytes) {
        truncated = true;
        return false;
      }
      kept.push({ text: message, bytes });
      keptBytes += bytes;
      return true;
    },
    logs(): string[] {
      if (!truncated) return kept.map(entry => entry.text);
      // The marker counts toward both caps: drop trailing lines until it fits.
      const out = kept.slice();
      let bytes = keptBytes;
      while (out.length > 0 && (out.length + 1 > maxLogLines || bytes + markerBytes > maxLogBytes)) {
        bytes -= out.pop()!.bytes;
      }
      if (out.length + 1 > maxLogLines || bytes + markerBytes > maxLogBytes) return out.map(entry => entry.text);
      return [...out.map(entry => entry.text), LOG_TRUNCATION_MARKER];
    },
  };
}

/**
 * Abort-aware FIFO semaphore: at most `limit` tasks run at once, the rest wait in order. Waiters
 * reject when the run aborts. One abort listener for the whole run, since a program decides how many
 * calls it queues.
 */
export function createSemaphore(limit: number, signal: AbortSignal) {
  const reason = () => signal.reason ?? new Error('Code Mode run aborted');
  let active = 0;
  let waiters: Array<{ resolve: () => void; reject: (error: unknown) => void } | undefined> = [];
  let head = 0;

  signal.addEventListener(
    'abort',
    () => {
      const pending = waiters.slice(head);
      waiters = [];
      head = 0;
      for (const waiter of pending) waiter?.reject(reason());
    },
    { once: true },
  );

  const release = () => {
    active -= 1;
    while (head < waiters.length) {
      const next = waiters[head];
      waiters[head] = undefined;
      head += 1;
      if (next) {
        active += 1;
        if (head >= 1024 && head * 2 >= waiters.length) {
          waiters = waiters.slice(head);
          head = 0;
        }
        next.resolve();
        return;
      }
    }
    waiters = [];
    head = 0;
  };

  const acquire = (): Promise<void> => {
    if (signal.aborted) return Promise.reject(reason());
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => waiters.push({ resolve, reject }));
  };

  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}
