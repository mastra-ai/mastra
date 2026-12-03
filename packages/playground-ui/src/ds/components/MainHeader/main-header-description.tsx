import { SkeletonText } from '@/ds/components/Skeleton/skeleton-text';
import { Txt } from '@/ds/components/Txt';


export type MainHeaderDescriptionProps = {
  children?: React.ReactNode;
  isLoading?: boolean;
};

export function MainHeaderDescription({ children, isLoading }: MainHeaderDescriptionProps) {
  return (
    <Txt
      variant="caption"
      tone="muted"
      className="mt-1 ml-1 flex max-w-140 flex-wrap gap-x-4 gap-y-1 first-of-type:mt-3"
    >
      {isLoading ? <SkeletonText line="" className="h-3 w-120 max-w-full" /> : children}
    </Txt>
  );
}
