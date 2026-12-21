import type { AgentControllerSessionSettings } from '@mastra/client-js';
import { useParams } from 'react-router';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { SettingsSections } from '@mastra/playground-ui/domains/factory';

import { useChatPermissions } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatPermissions';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';
import { useSettingsSection } from '../hooks/useSettingsSection';
import { useAgentControllerSettings } from '../../../../hooks/useAgentControllerSettings';
import {
  SettingsUpdateVerificationError,
  useUpdateAgentControllerSettingsMutation,
} from '../../../../hooks/useUpdateAgentControllerSettingsMutation';
import { AGENT_CONTROLLER_ID } from '../../chat/services/constants';
import { FactorySkillsSection } from '../../boardConfig/components/skills/FactorySkillsSection';
import { DebugSection } from './DebugSection';
import { ConnectionsSection } from './ConnectionsSection';
import { AccountSettingsSection } from './AccountSettingsSection';
import { ConnectToolsSection } from './ConnectToolsSection';
import { FactoryManagementSection } from './FactoryManagementSection';
import { IntakeSection } from './IntakeSection';
import { RepositoriesSection } from './RepositoriesSection';
import { BehaviorSettings } from './SettingsPanel.parts';
import { MemorySettings } from './MemorySettings';
import { ModelsSettings } from './models/ModelsSettings';

function getSettingsUpdateErrorMessage(error: unknown): string {
  if (error instanceof SettingsUpdateVerificationError) return error.message;
  if (error instanceof Error) return `Failed to update settings: ${error.message}`;
  return 'Failed to update settings';
}

export function SettingsPanel() {
  const section = useSettingsSection();
  const { factoryId } = useParams<{ factoryId: string }>();
  const { sessionId: chatSessionId, sessionThreadId, resourceId, resourceEnabled, baseUrl } = useChatSessionContext();
  const { permissions, setPermissionForCategory } = useChatPermissions();
  const hookArgs = {
    agentControllerId: AGENT_CONTROLLER_ID,
    sessionId: chatSessionId,
    baseUrl,
    enabled: resourceEnabled,
  };

  const settingsQuery = useAgentControllerSettings(hookArgs);
  const updateSettingsMutation = useUpdateAgentControllerSettingsMutation(hookArgs);
  const settings = settingsQuery.data ?? null;
  const sessionId = resourceEnabled ? chatSessionId : undefined;

  const onBehaviorChange = (updates: Partial<AgentControllerSessionSettings>) => {
    if (!settings) return Promise.resolve();

    return updateSettingsMutation
      .mutateAsync(updates)
      .catch(error => toast.error(getSettingsUpdateErrorMessage(error)));
  };

  return (
    <SettingsSections
      active={section}
      sections={{
        account: (
          <AccountSettingsSection
            notifications={{
              mode: settings?.notifications ?? 'off',
              disabled: !settings,
              onChange: notifications => void onBehaviorChange({ notifications }),
            }}
          />
        ),
        factory: <FactoryManagementSection />,
        connections: <ConnectionsSection />,
        repositories: <RepositoriesSection />,
        intake: (
          <div className="flex flex-col gap-8">
            <IntakeSection />
          </div>
        ),
        models: factoryId && <ModelsSettings factoryId={factoryId} />,
        memory: factoryId && (
          <MemorySettings
            factoryId={factoryId}
            sessionId={sessionId}
            threadId={sessionId ? (sessionThreadId ?? sessionId) : undefined}
            resourceId={resourceId}
          />
        ),
        tools: <ConnectToolsSection factoryId={factoryId} />,
        skills: factoryId && <FactorySkillsSection factoryId={factoryId} />,
        debug: <DebugSection />,
        behavior: (
          <BehaviorSettings
            settings={settings}
            onBehaviorChange={onBehaviorChange}
            permissions={permissions ?? null}
            setPermissionForCategory={setPermissionForCategory}
          />
        ),
      }}
    />
  );
}
