import { dataKeysAndValuesValueStyles } from './shared';
import { cn } from '@/lib/utils';

export interface DataKeysAndValuesValueProps {
  className?: string;
  /** Where the value sits in its column. `end` for figures, so they line up on their last digit. */
  align?: 'start' | 'end';
  children: React.ReactNode;
}

export function DataKeysAndValuesValue({ className, align = 'start', children }: DataKeysAndValuesValueProps) {
  return (
    <dd className={cn(dataKeysAndValuesValueStyles, 'truncate', align === 'end' && 'text-end', className)}>
      {children}
    </dd>
  );
}
