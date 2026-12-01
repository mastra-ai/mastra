import { useEffect, useRef } from 'react';

import { Txt } from '@/ds/components/Txt';

/** Mobile page title for the open settings section; the desktop title lives in the nav. */
export function SettingsHeader({ title, autoFocus = false }: { title: string; autoFocus?: boolean }) {
  const titleRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (autoFocus) titleRef.current?.focus();
  }, [autoFocus]);

  return (
    <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
      <Txt tone="ink" as="h1" variant="heading" ref={titleRef} tabIndex={-1} className="min-w-0 truncate md:hidden">
        {title}
      </Txt>
    </div>
  );
}
