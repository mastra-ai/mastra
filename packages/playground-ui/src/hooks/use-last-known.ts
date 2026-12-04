import { useEffect, useState } from 'react';

/** Checks what storage returned: a type guard, or a schema with `safeParse` (zod). */
export type LastKnownCheck<T> =
  | ((stored: unknown) => stored is T)
  | { safeParse: (stored: unknown) => { success: true; data: T } | { success: false } };

function check<T>(isValue: LastKnownCheck<T>, stored: unknown): T | undefined {
  if (typeof isValue === 'function') return isValue(stored) ? stored : undefined;
  const parsed = isValue.safeParse(stored);
  return parsed.success ? parsed.data : undefined;
}

function readStored<T>(key: string, isValue: LastKnownCheck<T>): T | undefined {
  try {
    const stored = localStorage.getItem(key);
    if (stored === null) return undefined;
    return check(isValue, JSON.parse(stored));
  } catch {
    return undefined;
  }
}

/**
 * The value once it has loaded, else the last value this browser saw for `key`, else `undefined`. For UI that
 * depends on data but should look settled on reload, like a nav item that shows only when a list isn't empty:
 * render the last known value at once and reconcile when the data arrives, so the layout only moves when the data
 * actually changed. `undefined` means it was never seen: show a skeleton in its place.
 *
 * Scope `key` to what the value belongs to (a server, an org, a project). `isValue` checks what storage returns, so a
 * stale or hand-edited entry is ignored.
 */
export function useLastKnown<T>(key: string, value: T | undefined, isValue: LastKnownCheck<T>): T | undefined {
  const [stored, setStored] = useState(() => ({ key, value: readStored(key, isValue) }));
  const lastKnown = stored.key === key ? stored.value : readStored(key, isValue);

  useEffect(() => {
    if (value === undefined) return;
    setStored({ key, value });
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Without storage the value still shows once loaded; only the reload is less settled.
    }
  }, [key, value]);

  return value ?? lastKnown;
}
