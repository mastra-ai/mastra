import { Skeleton } from '@/ds/components/Skeleton';
import { controlHeight } from '@/ds/primitives/control-size';
import type { ControlSize } from '@/ds/primitives/control-size';
import { cn } from '@/lib/utils';

const SQUARE: Record<ControlSize, string> = { sm: 'size-control-sm', md: 'size-control-md', lg: 'size-control-lg' };

/**
 * A form control's place while its value loads: a pill at the control's height. `className` sets its width
 * (`w-full`, `w-36`); a round icon control is `square`.
 */
export function ControlSkeleton({
  size = 'sm',
  square = false,
  className,
}: {
  size?: ControlSize;
  square?: boolean;
  className?: string;
}) {
  return (
    <Skeleton
      aria-hidden
      className={cn(square ? SQUARE[size] : controlHeight[size], 'shrink-0 rounded-full', className)}
    />
  );
}
