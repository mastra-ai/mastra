import type { ReactNode } from 'react';
import { Txt } from '@/ds/components/Txt';

export function SkillSaveBar({
  notices,
  status,
  children,
}: {
  notices?: ReactNode;
  status: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="sticky bottom-4 z-10 flex flex-col gap-3 rounded-card bg-card p-3 shadow-overlay dark:bg-muted">
      {notices}
      <div className="flex items-center gap-3">
        <Txt variant="body-sm" tone="muted" className="min-w-0 flex-1" role="status">
          {status}
        </Txt>
        {children}
      </div>
    </div>
  );
}
