import { ModelNotice } from '@mastra/playground-ui/domains/llm';
import { useLLMProviders } from '@mastra/react/hooks/llm';
import { providerNotice, useOnMastraPlatform } from '../model-setup';
import { findProviderById } from '../utils';
import { ModelSetupGuide } from './model-setup-guide';

/**
 * What stops the picked provider's models from running in this Studio, with the guide to set it up: the composer
 * picker's notice, for the provider + model fields of forms.
 */
export function ProviderSetupNotice({ provider }: { provider: string }) {
  const { data } = useLLMProviders();
  const { onPlatform } = useOnMastraPlatform();
  const providers = data?.providers ?? [];
  const current = provider ? findProviderById(providers, provider) : undefined;
  const notice = current ? providerNotice(current, providers, onPlatform) : undefined;
  if (!notice) return null;
  return (
    <>
      <ModelSetupGuide />
      <ModelNotice role="status" action={notice.action}>
        {notice.message}
      </ModelNotice>
    </>
  );
}
