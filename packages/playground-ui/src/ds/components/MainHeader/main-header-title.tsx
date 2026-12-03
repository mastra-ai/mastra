import { SkeletonText } from '@/ds/components/Skeleton/skeleton-text';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export type MainHeaderTitleProps = {
  children?: React.ReactNode;
  isLoading?: boolean;
};

export function MainHeaderTitle({ children, isLoading }: MainHeaderTitleProps) {
  return (
    <Txt
      as="h1"
      variant="heading"
      tone="ink"
      className={cn(
        'flex items-center gap-2',
        '[&>svg]:size-[1.25em] [&>svg]:opacity-50',
      )}
    >
      {isLoading ? <SkeletonText line="" className="h-4 w-60 max-w-full" /> : children}
    </Txt>
  );
}
