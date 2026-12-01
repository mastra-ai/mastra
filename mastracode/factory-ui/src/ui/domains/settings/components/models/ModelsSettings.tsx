import { FactorySettingsHostContext, ModelsSection } from '@mastra/playground-ui/domains/factory';

import { VoiceInputSettings } from '../voice/VoiceInputSettings';
import { useFactoryModelRouting } from './routing/ModelRoutingSection';

export function ModelsSettings({ factoryId }: { factoryId: string }) {
  return <FactoryModels key={factoryId} factoryId={factoryId} />;
}

function FactoryModels({ factoryId }: { factoryId: string }) {
  const routing = useFactoryModelRouting(factoryId);
  return (
    <FactorySettingsHostContext.Provider
      value={{ models: { routing, voice: <VoiceInputSettings factoryId={factoryId} /> } }}
    >
      <ModelsSection />
    </FactorySettingsHostContext.Provider>
  );
}
