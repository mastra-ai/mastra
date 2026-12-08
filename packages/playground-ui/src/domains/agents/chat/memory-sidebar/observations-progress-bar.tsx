import type { ObservationalMemoryRoleSettings } from './lib/observational-memory-settings';
import { ObservationalMemoryProgressBar } from './observational-memory-progress-bar';

export interface ObservationsProgressBarProps {
  tokens: number;
  threshold: number;
  isReflecting: boolean;
  settings: ObservationalMemoryRoleSettings;
  totalBudget: number;
}

/** How close the observations are to the threshold that makes the reflector condense them. */
export function ObservationsProgressBar({
  tokens,
  threshold,
  isReflecting,
  settings,
  totalBudget,
}: ObservationsProgressBarProps) {
  return (
    <ObservationalMemoryProgressBar
      label="Observations"
      activeLabel="reflecting"
      settingsOwner="Reflector"
      tokens={tokens}
      threshold={threshold}
      isActive={isReflecting}
      settings={settings}
      totalBudget={totalBudget}
    />
  );
}
