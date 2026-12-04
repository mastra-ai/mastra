import { Skeleton, SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';
import { cn } from '@/lib/utils';

/** The inset an onboarding section's choices sit in (Factory's `OnboardingInset`). */
const INSET = 'bg-nested flex min-w-0 flex-col gap-0.5 rounded-xl p-1';
/** One onboarding choice row (Factory's `ONBOARDING_CHOICE_ROW`). */
const CHOICE_ROW = 'flex min-w-0 items-start gap-3 rounded-lg p-3';
/** A choice row's icon box (Factory's `OnboardingChoiceIcon`). */
const CHOICE_ICON = 'flex size-5 shrink-0 items-center justify-center';
/** One repository in the onboarding repository list. */
const REPOSITORY_ROW = 'flex items-center gap-3 rounded-lg px-3 py-2.5';

/** Onboarding's connection rows (an account to connect) while their status loads. */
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

/** Onboarding's account choices (personal, organization…) while they load. */
export function OnboardingScopeChoiceSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div role="status" aria-label="Loading account options" className={INSET}>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} aria-hidden className={CHOICE_ROW}>
          <span className={CHOICE_ICON}>
            <Skeleton className="size-icon-md" />
          </span>
          <SkeletonText line="text-label min-h-5" className="w-44" />
        </div>
      ))}
    </div>
  );
}

/** Onboarding's model lane (a provider choice with its picker) while the providers load. */
export function OnboardingLaneSkeleton() {
  return (
    <div role="status" aria-label="Loading model providers" className={cn(INSET, 'gap-0 p-3')}>
      <div aria-hidden className="flex min-w-0 flex-col gap-3">
        <Skeleton className="h-control-sm w-full rounded-full" />
        <div className="flex min-w-0 items-start gap-3">
          <span className={CHOICE_ICON}>
            <Skeleton className="size-icon-md" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <SkeletonText line="text-label min-h-5" className="w-28" />
            <SkeletonText line="text-meta" className="w-52" />
          </span>
        </div>
      </div>
    </div>
  );
}

/** Onboarding's repository list while a host's repositories load. */
export function OnboardingRepositoryRowsSkeleton({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <SkeletonRows label={label} rows={rows} className="gap-0.5">
      <div aria-hidden className={REPOSITORY_ROW}>
        <Skeleton className="size-4 shrink-0 rounded-full" />
        <span className="min-w-0 flex-1">
          <SkeletonText line="text-caption" className="w-40" />
          <SkeletonText line="text-meta" className="mt-0.5 w-20" />
        </span>
      </div>
    </SkeletonRows>
  );
}
