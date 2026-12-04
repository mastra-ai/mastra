import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';

const bars = (count: number, className: string) =>
  Array.from({ length: count }, (_, i) => <SkeletonText key={i} className={className} />);

export const TwoPanePickerSkeleton = ({ label, testId }: { label: string; testId: string }) => (
  <div
    role="status"
    aria-label={label}
    className="grid h-full min-h-0 grid-cols-[280px_minmax(0,1fr)] overflow-hidden"
    data-testid={testId}
  >
    <div aria-hidden className="flex min-h-0 flex-col gap-3 border-r border-border p-4">
      <SkeletonText className="h-10 w-full" />
      <SkeletonText className="w-28" />
      {bars(4, 'h-control-sm w-full')}
    </div>
    <div aria-hidden className="flex min-h-0 flex-col gap-4 p-4">
      <SkeletonText className="h-10 w-full max-w-[30ch]" />
      <div className="flex flex-col gap-3">
        <SkeletonText className="w-24" />
        <div className="grid grid-cols-1 content-start gap-2 2xl:grid-cols-3 sm:grid-cols-2 lg:gap-4">
          {bars(6, 'h-20 rounded-lg')}
        </div>
      </div>
    </div>
  </div>
);
