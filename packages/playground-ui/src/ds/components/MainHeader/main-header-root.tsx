import React from 'react';
import { SkeletonText } from '@/ds/components/Skeleton/skeleton-text';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export interface MainHeaderRootProps {
  children?: React.ReactNode;
  title?: string | 'loading';
  description?: string | 'loading';
  icon?: React.ReactNode;
  withMargins?: boolean;
  className?: string;
}

export function MainHeaderRoot({
  children,
  title,
  description,
  icon,
  className,
  withMargins = true,
}: MainHeaderRootProps) {
  const titleIsLoading = title === 'loading';
  const descriptionIsLoading = description === 'loading';

  return children ? (
    <header
      className={cn(
        'grid w-full grid-cols-[1fr_auto] gap-8',
        {
          'mt-6 mb-4': withMargins,
        },
        className,
      )}
    >
      {children}
    </header>
  ) : (
    <header className={cn('grid gap-1 py-3', className)}>
      <Txt
        as="h1"
        variant="heading"
        tone="ink"
        className="flex items-center gap-2 [&>svg]:size-6 [&>svg]:text-muted-foreground"
      >
        {titleIsLoading ? (
          <SkeletonText line="" className="h-4 w-60 max-w-full" />
        ) : (
          <>
            {icon && icon} {title}
          </>
        )}
      </Txt>
      {description && (
        <Txt
          variant="caption"
          tone="muted"
          className="m-0"
        >
          {descriptionIsLoading ? <SkeletonText line="" className="h-3 w-120 max-w-full" /> : description}
        </Txt>
      )}
    </header>
  );
}
