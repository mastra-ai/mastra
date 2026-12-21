import { PhaseArrivalRulesError, PhaseArrivalRulesSkeleton } from './phase-arrival-rules-parts';
import { PhaseArrivalRulesRoot } from './phase-arrival-rules-root';

/** The `rules` of a `BoardPhaseSetupCard`, with the parts its host shows while they load or when they failed. */
export const PhaseArrivalRules = Object.assign(PhaseArrivalRulesRoot, {
  Skeleton: PhaseArrivalRulesSkeleton,
  Error: PhaseArrivalRulesError,
});
