import { FactorySettingsHostContext, ModelsSection } from '@mastra/playground-ui/domains/factory';

import { VoiceInputSettings } from '../voice/VoiceInputSettings';
import { ModelRoutingSection } from './routing/ModelRoutingSection';

export function ModelsSettings({ factoryId }: { factoryId: string }) {
  return (
    <FactorySettingsHostContext.Provider
      value={{
        models: {
          routing: <ModelRoutingSection factoryId={factoryId} />,
          voice: <VoiceInputSettings key={factoryId} factoryId={factoryId} />,
        },
      }}
    >
      <ModelsSection />
    </FactorySettingsHostContext.Provider>
  );
}
