import type { ReactNode } from 'react';
import { DetailsCardFactText } from './details-card-fact-text';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export interface DetailsCardFactProps {
  icon?: ReactNode;
  label: ReactNode;
  value: ReactNode;
  valueIcon?: ReactNode;
}

export function DetailsCardFact({ icon, label, value, valueIcon }: DetailsCardFactProps) {
  const isText = typeof value === 'number' || (typeof value === 'string' && value.length > 0);

  return (
    <div className="flex items-center justify-between gap-3">
      <span className="flex min-w-0 items-center gap-2">
        {icon ? (
          <span aria-hidden="true" className="flex size-icon-sm shrink-0 items-center justify-center [&>*]:size-full">
            {icon}
          </span>
        ) : null}
        <Txt as="span" variant="body-sm" tone="ink" truncate className="min-w-0">
          {label}
        </Txt>
      </span>
      <span className={cn('flex min-w-0 items-center justify-end gap-1.5', isText ? 'max-w-1/2' : 'shrink-0')}>
        {valueIcon ? <span className="flex shrink-0">{valueIcon}</span> : null}
        {isText ? (
          <DetailsCardFactText key={value} value={String(value)} />
        ) : (
          <Txt as="span" variant="body-sm" tone="muted" className="shrink-0">
            {value}
          </Txt>
        )}
      </span>
    </div>
  );
}
