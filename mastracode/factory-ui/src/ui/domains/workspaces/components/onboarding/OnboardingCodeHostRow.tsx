import { Switch } from '@mastra/playground-ui/components/Switch';
import { GithubIcon } from '@mastra/playground-ui/icons/GithubIcon';

import { GitLabIcon } from '../../../../ui/icons';
import type { SourceControlRepository } from '../../services/github';
import { HOST_NAMES, repositoryHost } from '../../services/sourceControlHosts';
import { OnboardingConnectionRow } from './OnboardingConnectionRow';

/**
 * The codebase step's repositories as one issue source. Unlike a tracker there is nothing to connect:
 * they were picked in the first step, so the switch only decides whether they feed the board.
 */
export function OnboardingCodeHostRow({
  repositories,
  enabled,
  onEnabledChange,
}: {
  /** Never empty; one setup picks them all from one host. */
  repositories: [SourceControlRepository, ...SourceControlRepository[]];
  enabled: boolean;
  /** Omitted where the choice cannot be stored, which leaves the switch read-only. */
  onEnabledChange?: (enabled: boolean) => void;
}) {
  const [first] = repositories;
  const host = repositoryHost(first);
  const name = HOST_NAMES[host];
  const others = repositories.length - 1;
  return (
    <OnboardingConnectionRow
      icon={host === 'gitlab' ? <GitLabIcon /> : <GithubIcon />}
      name={name}
      description={`Sync issues from ${first.fullName}${others > 0 ? ` and ${others} more` : ''}`}
      action={
        <Switch
          aria-label={`Sync ${name} issues`}
          checked={enabled}
          disabled={onEnabledChange === undefined}
          onCheckedChange={onEnabledChange}
        />
      }
    />
  );
}
