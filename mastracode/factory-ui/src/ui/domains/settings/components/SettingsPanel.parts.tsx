import type {
  AgentControllerSessionSettings,
  PermissionPolicy,
  PermissionRules,
  ToolCategory,
} from '@mastra/client-js';
import { BehaviorSection, FactorySettingsHostContext } from '@mastra/playground-ui/domains/factory';

interface BehaviorSettingsProps {
  settings: AgentControllerSessionSettings | null;
  onBehaviorChange: (updates: Partial<AgentControllerSessionSettings>) => Promise<unknown>;
  permissions: PermissionRules | null;
  setPermissionForCategory: (category: ToolCategory, policy: PermissionPolicy) => Promise<void>;
}

export function BehaviorSettings(behavior: BehaviorSettingsProps) {
  return (
    <FactorySettingsHostContext.Provider value={{ behavior }}>
      <BehaviorSection />
    </FactorySettingsHostContext.Provider>
  );
}
