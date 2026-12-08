import { Skeleton } from '@mastra/playground-ui/components/Skeleton';

interface TwoPanePickerSkeletonProps {
  testId: string;
}

export const TwoPanePickerSkeleton = ({ testId }: TwoPanePickerSkeletonProps) => (
  <div className="h-full min-h-0 overflow-hidden">
    <div className="grid h-full min-h-0 grid-cols-[280px_minmax(0,1fr)] overflow-hidden" data-testid={testId}>
      <div className="flex h-full min-h-0 flex-col gap-3 border-r border-border px-4 py-4">
        <Skeleton shape="pill" className="h-10 w-full" />
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-7 w-full" />
        <Skeleton className="h-7 w-full" />
        <Skeleton className="h-7 w-full" />
        <Skeleton className="h-7 w-full" />
      </div>

      <div className="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-4 px-4 py-4">
        <div className="max-w-[30ch] shrink-0">
          <Skeleton shape="pill" className="h-10 w-full" />
        </div>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          <div className="flex flex-col gap-3">
            <Skeleton className="h-4 w-24" />
            <div className="grid grid-cols-1 content-start gap-2 2xl:grid-cols-3 sm:grid-cols-2 lg:gap-4">
              <Skeleton shape="box" className="h-20" />
              <Skeleton shape="box" className="h-20" />
              <Skeleton shape="box" className="h-20" />
              <Skeleton shape="box" className="h-20" />
              <Skeleton shape="box" className="h-20" />
              <Skeleton shape="box" className="h-20" />
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
);
