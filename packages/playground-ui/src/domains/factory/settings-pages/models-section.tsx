import { ModelRoutingView } from '../models/model-routing-view';

import { useFactorySettingsSlice } from './factory-settings-host';

export function ModelsSection() {
  const { routing, voice } = useFactorySettingsSlice('models');
  return (
    <>
      <ModelRoutingView {...routing} />
      {voice}
    </>
  );
}
