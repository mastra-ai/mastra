import type { ReactNode } from 'react';

/** A small mark before a thread's title: where it came from or who can see it, named for screen readers. */
export function ThreadRowMarker({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span role="img" aria-label={label} title={label} className="flex shrink-0 text-placeholder">
      {children}
    </span>
  );
}
