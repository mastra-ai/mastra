import { useEffect, useState } from 'react';

function readStored<T>(key: string, isValue: (stored: unknown) => stored is T): T | undefined {
  try {
    const stored = localStorage.getItem(key);
    if (stored === null) return undefined;
    const parsed: unknown = JSON.parse(stored);
    return isValue(parsed) ? parsed : undefined;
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
export function useLastKnown<T>(
  key: string,
  value: T | undefined,
  isValue: (stored: unknown) => stored is T,
): T | undefined {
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
