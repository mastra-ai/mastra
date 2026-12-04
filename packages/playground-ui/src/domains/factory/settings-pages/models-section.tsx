import { useFactorySettingsSlice } from './factory-settings-host';

export function ModelsSection() {
  const { routing, voice } = useFactorySettingsSlice('models');
  return (
    <>
      {routing}
      {voice}
    </>
  );
}
