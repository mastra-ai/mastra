import { Notice } from '@mastra/playground-ui/components/Notice';
import {
  AddSandboxEnvButton as AddSandboxEnvButtonView,
  SandboxEnvList,
} from '@mastra/playground-ui/components/SandboxEnvList';
import { SettingsContainer, SettingsSkeleton } from '@mastra/playground-ui/new/settings';

import { useSandboxEnvMutations, useSandboxEnvsQuery } from '../../../../../hooks/useSandboxEnvs';
import { relativeTime } from '@mastra/playground-ui/domains/factory';

/** Opens the add dialog; rendered as the Environment variables subsection action. */
export function AddSandboxEnvButton({ factoryId }: { factoryId: string }) {
  const envsQuery = useSandboxEnvsQuery(factoryId);
  const mutations = useSandboxEnvMutations(factoryId);
  return (
    <AddSandboxEnvButtonView
      envs={envsQuery.data?.envs}
      writable={Boolean(envsQuery.data?.writable)}
      mutations={mutations}
    />
  );
}

/** The Factory's sandbox environment variables. */
export function SandboxEnvsBlock({ factoryId }: { factoryId: string }) {
  const envsQuery = useSandboxEnvsQuery(factoryId);
  const mutations = useSandboxEnvMutations(factoryId);

  if (envsQuery.isError) {
    const message = envsQuery.error instanceof Error ? envsQuery.error.message : 'Failed to load environment variables';
    return <Notice variant="destructive">{message}</Notice>;
  }
  // The list's card with one row, the size of its empty state, until the variables load.
  if (!envsQuery.data) {
    return (
      <SettingsContainer>
        <SettingsSkeleton label="Loading environment variables" rows={1} />
      </SettingsContainer>
    );
  }

  return (
    <SandboxEnvList
      envs={envsQuery.data.envs}
      writable={envsQuery.data.writable}
      mutations={mutations}
      formatUpdatedAt={iso => relativeTime(iso)}
    />
  );
}
