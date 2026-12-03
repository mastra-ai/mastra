import type { ComponentPropsWithoutRef } from 'react';

import { SkeletonText } from '@/ds/components/Skeleton/skeleton-text';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export interface PageHeaderTitleProps extends ComponentPropsWithoutRef<'h1'> {
  isLoading?: boolean;
}

export function PageHeaderTitle({ children, className, isLoading, ...props }: PageHeaderTitleProps) {
  return (
    <Txt
      as="h1"
      variant="heading"
      tone="ink"
      data-slot="page-header-title"
      className={cn(
        'flex min-w-0 items-center gap-2 wrap-anywhere',
        className,
      )}
      {...props}
    >
      {isLoading ? <SkeletonText line="" className="h-4 w-60 max-w-full" /> : children}
    </Txt>
  );
}
