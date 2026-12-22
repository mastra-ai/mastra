import { useState } from 'react';

/** The span column's width before the user resizes it: what the trace drawer widens by when a span opens. */
export const SPAN_DEFAULT_WIDTH = 480;

const pixelWidth = (value: unknown) => (typeof value === 'number' && value > 0 ? value : undefined);

// localStorage access throws when storage is blocked (privacy modes, sandboxed iframes) and stored
// values may be corrupted; fall back to the default width instead of crashing the panel.
function readSpanWidth(key: string | undefined): number | undefined {
  if (!key) return undefined;
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!stored || typeof stored !== 'object' || !('span' in stored)) return undefined;
    return pixelWidth(stored.span);
  } catch {
    return undefined;
  }
}

function writeSpanWidth(key: string, width: number) {
  try {
    localStorage.setItem(key, JSON.stringify({ span: width }));
  } catch {
    // Persisting is best-effort.
  }
}

/**
 * The span column's width in pixels, remembered per trace entity type (`layoutKey`, which may only be known
 * once the spans load). `resize` follows a drag; `commit` also stores the width. Only a resize the user
 * makes is stored.
 */
export function useSpanColumnWidth(layoutKey: string | undefined) {
  const storageKey = layoutKey ? `mastra:trace-panel-widths:${layoutKey}` : undefined;
  // The width the user resized to, for the entity type it was resized for.
  const [resized, setResized] = useState<{ storageKey?: string; width: number }>();
  const width =
    resized && resized.storageKey === storageKey ? resized.width : (readSpanWidth(storageKey) ?? SPAN_DEFAULT_WIDTH);

  return {
    width,
    resize: (next: number) => setResized({ storageKey, width: next }),
    commit: (next: number) => {
      setResized({ storageKey, width: next });
      if (storageKey) writeSpanWidth(storageKey, next);
    },
  };
}
