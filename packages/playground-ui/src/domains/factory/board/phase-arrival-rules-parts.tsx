import { Muted } from './phase-walkthrough';
import { SkeletonText } from '@/ds/components/Skeleton';

/** The rules of a phase while the intake routes load. */
export function PhaseArrivalRulesSkeleton() {
  return <SkeletonText line="text-caption" className="h-3 w-24" />;
}

/** The rules of a phase when the intake routes failed to load. */
export function PhaseArrivalRulesError() {
  return <Muted>Rules didn’t load</Muted>;
}
