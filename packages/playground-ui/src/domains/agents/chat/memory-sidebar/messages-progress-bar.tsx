import type { ObservationalMemoryRoleSettings } from './lib/observational-memory-settings';
import { ObservationalMemoryProgressBar } from './observational-memory-progress-bar';

export interface MessagesProgressBarProps {
  tokens: number;
  threshold: number;
  isObserving: boolean;
  settings: ObservationalMemoryRoleSettings;
  totalBudget: number;
}

/** How close the unobserved messages are to the threshold that makes the observer run. */
export function MessagesProgressBar({
  tokens,
  threshold,
  isObserving,
  settings,
  totalBudget,
}: MessagesProgressBarProps) {
  return (
    <ObservationalMemoryProgressBar
      label="Messages"
      activeLabel="observing"
      settingsOwner="Observer"
      tokens={tokens}
      threshold={threshold}
      isActive={isObserving}
      settings={settings}
      totalBudget={totalBudget}
    />
  );
}
