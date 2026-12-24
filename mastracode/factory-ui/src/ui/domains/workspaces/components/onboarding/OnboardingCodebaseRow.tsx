import type { SourceControlRepository } from '../../services/github';
import { defaultFactoryName } from '../../services/onboardingFlow';
import { OnboardingDoneRow, OnboardingNextRow } from './OnboardingStepRow';
import type { ChangeSectionProps } from './OnboardingStepRow';

/** Codebase while closed: the picked repositories (with the branch of a single one), plus any custom factory name. */
export function OnboardingCodebaseRow({
  repositories = [],
  factoryName,
  ...change
}: ChangeSectionProps & { repositories?: SourceControlRepository[]; factoryName?: string }) {
  const [first] = repositories;
  if (!first) return <OnboardingNextRow section="vcs" />;
  const trimmedName = factoryName?.trim();
  if (repositories.length === 1) {
    const value = trimmedName && trimmedName !== first.name ? `${trimmedName} · ${first.fullName}` : first.fullName;
    return <OnboardingDoneRow section="vcs" value={value} subValue={first.defaultBranch} {...change} />;
  }
  const names = repositories.map(repository => repository.fullName).join(', ');
  const custom = trimmedName && trimmedName !== defaultFactoryName(repositories);
  return (
    <OnboardingDoneRow
      section="vcs"
      value={custom ? `${trimmedName} · ${names}` : names}
      subValue={`${repositories.length} repositories`}
      {...change}
    />
  );
}
