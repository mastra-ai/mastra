import type { ComponentPropsWithoutRef } from 'react';

import { SkeletonText } from '@/ds/components/Skeleton/skeleton-text';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export interface PageHeaderDescriptionProps extends ComponentPropsWithoutRef<'p'> {
  isLoading?: boolean;
}

export function PageHeaderDescription({ children, className, isLoading, ...props }: PageHeaderDescriptionProps) {
  return (
    <Txt
      variant="caption"
      tone="muted"
      data-slot="page-header-description"
      className={cn(
        'flex max-w-140 flex-wrap gap-x-4 gap-y-1 text-pretty',
        className,
      )}
      {...props}
    >
      {isLoading ? <SkeletonText line="" className="h-3 w-120 max-w-full" /> : children}
    </Txt>
  );
}
