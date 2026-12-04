import { RulePanelError, RulePanelRoot, RulePanelSkeleton } from './rule-panel-root';

export type { RulePanelProps, RulePanelErrorProps } from './rule-panel-root';

export const RulePanel = Object.assign(RulePanelRoot, {
  Skeleton: RulePanelSkeleton,
  Error: RulePanelError,
});
