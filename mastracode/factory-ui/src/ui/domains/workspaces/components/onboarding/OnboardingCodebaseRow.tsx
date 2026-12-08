import type { SourceControlRepository } from '../../services/github';
import { OnboardingDoneRow, OnboardingNextRow } from './OnboardingStepRow';
import type { ChangeSectionProps } from './OnboardingStepRow';

/** Codebase while closed: the picked repository and branch, plus any custom factory name. */
export function OnboardingCodebaseRow({
  repository,
  factoryName,
  ...change
}: ChangeSectionProps & { repository?: SourceControlRepository; factoryName?: string }) {
  if (!repository) return <OnboardingNextRow section="vcs" />;
  const trimmedName = factoryName?.trim();
  const value =
    trimmedName && trimmedName !== repository.name ? `${trimmedName} · ${repository.fullName}` : repository.fullName;
  return <OnboardingDoneRow section="vcs" value={value} subValue={repository.defaultBranch} {...change} />;
}
