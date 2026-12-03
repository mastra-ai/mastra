import { Skeleton, SkeletonRows, SkeletonText } from '@mastra/playground-ui/components/Skeleton';

export function OnboardingConnectionSkeleton({ label, rows = 1 }: { label: string; rows?: number }) {
  return (
    <SkeletonRows label={label} rows={rows} className="gap-0.5">
      <div aria-hidden className="flex min-h-15 min-w-0 items-center gap-3 rounded-lg px-3 py-2.5">
        <Skeleton className="size-icon-md shrink-0" />
        <div className="min-w-0 flex-1 basis-40">
          <SkeletonText line="text-caption" className="w-24 max-w-full" />
          <SkeletonText line="text-meta" className="mt-1 w-4/5" />
        </div>
        <Skeleton className="h-control-md w-20 shrink-0 rounded-full" />
      </div>
    </SkeletonRows>
  );
}
