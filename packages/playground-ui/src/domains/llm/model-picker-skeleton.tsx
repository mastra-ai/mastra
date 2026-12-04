import { Skeleton } from '@/ds/components/Skeleton';

/**
 * `ModelPicker`'s trigger while its providers load: the same small pill, so the composer's action row keeps its
 * shape. Lighter than the default skeleton fill, since the composer surface is already light.
 */
export function ModelPickerSkeleton() {
  return (
    <Skeleton
      aria-hidden
      className="h-control-sm w-32 rounded-full bg-fill-subtle before:via-fill"
      data-testid="model-picker-skeleton"
    />
  );
}
