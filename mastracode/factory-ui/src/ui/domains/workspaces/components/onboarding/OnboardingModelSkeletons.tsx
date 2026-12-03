import { Skeleton, SkeletonText } from '@mastra/playground-ui/components/Skeleton';

import { ONBOARDING_CHOICE_ROW, OnboardingChoiceIcon } from './OnboardingChoiceRow';
import { OnboardingInset } from './OnboardingInset';
const SCOPES = 3;

export function OnboardingScopeChoiceSkeleton() {
  return (
    <OnboardingInset role="status" aria-label="Loading account options">
      {Array.from({ length: SCOPES }, (_, index) => (
        <div key={index} aria-hidden className={ONBOARDING_CHOICE_ROW}>
          <OnboardingChoiceIcon>
            <Skeleton className="size-icon-md" />
          </OnboardingChoiceIcon>
          <SkeletonText line="text-label min-h-5" className="w-44" />
        </div>
      ))}
    </OnboardingInset>
  );
}

export function OnboardingLaneSkeleton() {
  return (
    <OnboardingInset role="status" aria-label="Loading model providers" className="gap-0 p-3">
      <div aria-hidden className="flex min-w-0 flex-col gap-3">
        <Skeleton className="h-control-sm w-full rounded-full" />
        <div className="flex min-w-0 items-start gap-3">
          <OnboardingChoiceIcon>
            <Skeleton className="size-icon-md" />
          </OnboardingChoiceIcon>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <SkeletonText line="text-label min-h-5" className="w-28" />
            <SkeletonText line="text-meta" className="w-52" />
          </span>
        </div>
      </div>
    </OnboardingInset>
  );
}
