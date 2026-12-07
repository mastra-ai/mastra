import type { Provider } from '@mastra/client-js';
import { InlineCode } from '@mastra/playground-ui/components/InlineCode';
import { gatewayCreditsPickerNotice } from '@mastra/playground-ui/domains/llm';
import type { GatewayCredits, ModelPickerNotice, ModelPickerProvider } from '@mastra/playground-ui/domains/llm';
import { useSyncExternalStore } from 'react';
import { ModelSetupLink } from './components/model-setup-link';
import { useMastraPlatform } from '@/lib/mastra-platform/hooks/use-mastra-platform';

export const GATEWAY_PROVIDER_ID = 'mastra';
export const GATEWAY_ENV = 'MASTRA_GATEWAY_API_KEY';

// The Mastra dashboard, as the CLI's MASTRA_PROJECTS_URL defaults to.
const MASTRA_URL = 'https://projects.mastra.ai';

/** Where each lab hands out API keys; others fall back to the provider's docs. */
const KEY_URLS: Record<string, string> = {
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  google: 'https://aistudio.google.com/apikey',
  groq: 'https://console.groq.com/keys',
  mistral: 'https://console.mistral.ai/api-keys',
  xai: 'https://console.x.ai',
  openrouter: 'https://openrouter.ai/settings/keys',
};

/**
 * Pages on Mastra for this Studio. A deployed Studio knows its organization and project, so it links straight to them;
 * local Studio doesn't, so it opens the dashboard.
 */
export function platformUrls(orgId?: string, projectId?: string) {
  const org = orgId ? `${MASTRA_URL}/orgs/${orgId}` : undefined;
  const project = org && projectId ? `${org}/projects/${projectId}` : undefined;
  return {
    gatewayKeys: org ? `${org}/gateway/api-keys` : MASTRA_URL,
    // Mastra opens it on the organization's add-credits page; without one, the dashboard picks the organization.
    addCredits: orgId ? `${MASTRA_URL}/add-credits/${encodeURIComponent(orgId)}` : MASTRA_URL,
    project: project
      ? { settings: `${project}/settings`, envVars: `${project}/settings/environment-variables` }
      : undefined,
  };
}

/**
 * Whether Studio runs on Mastra Platform with its organization and project known, so the guide can link to the
 * project's settings. The notices and the guide both follow this, so they never disagree.
 */
export function useOnMastraPlatform() {
  const { isMastraPlatform, mastraOrganizationId, mastraPlatformProjectId } = useMastraPlatform();
  const links = platformUrls(mastraOrganizationId, mastraPlatformProjectId);
  return { onPlatform: isMastraPlatform && Boolean(links.project), links };
}

export type MastraPlatformSetup = ReturnType<typeof useOnMastraPlatform>;

/**
 * The Mastra Gateway's credits as this Studio's server read them from the gateway, with where to add more. Undefined
 * until the server reports them, e.g. without a Gateway key.
 */
export function gatewayCredits(registry: Provider[], addCreditsUrl: string): GatewayCredits | undefined {
  const credits = registry.find(entry => entry.id === GATEWAY_PROVIDER_ID)?.credits;
  return credits && { ...credits, addCreditsUrl };
}

export type ModelSetupGuide =
  | { kind: 'gateway' }
  | { kind: 'provider'; providerId: string; name: string; envVar: string; keyUrl?: string };

// Module state: the guide opens from the picker's popover and the composer's notice, and outlives both.
let currentGuide: ModelSetupGuide | undefined;
const listeners = new Set<() => void>();
const setGuide = (guide: ModelSetupGuide | undefined) => {
  currentGuide = guide;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const openModelSetupGuide = (guide: ModelSetupGuide) => setGuide(guide);
export const closeModelSetupGuide = () => setGuide(undefined);
export const useModelSetupGuide = () => useSyncExternalStore(subscribe, () => currentGuide);

const envVarOf = (provider?: Pick<Provider, 'envVar'>) =>
  Array.isArray(provider?.envVar) ? provider.envVar.join(', ') : (provider?.envVar ?? '');

/** What stops a provider's models from running in this Studio, and the guide to fix it. */
export function providerNotice(
  provider: Pick<ModelPickerProvider, 'id' | 'name' | 'connected'>,
  registry: Provider[],
  platform: MastraPlatformSetup,
): ModelPickerNotice | undefined {
  if (provider.connected !== false) {
    return provider.id === GATEWAY_PROVIDER_ID
      ? gatewayCreditsPickerNotice(gatewayCredits(registry, platform.links.addCredits))
      : undefined;
  }
  const { onPlatform } = platform;
  if (provider.id === GATEWAY_PROVIDER_ID) {
    return {
      message: onPlatform ? (
        'Turn on the deploy key to use the Gateway'
      ) : (
        <>
          Set <InlineCode>{GATEWAY_ENV}</InlineCode> to use the Gateway
        </>
      ),
      action: <ModelSetupLink guide={{ kind: 'gateway' }} />,
    };
  }
  const registered = registry.find(entry => entry.id === provider.id);
  const envVar = envVarOf(registered);
  if (!envVar) return undefined;
  return {
    message: (
      <>
        Set <InlineCode>{envVar}</InlineCode> to use {provider.name}
      </>
    ),
    action: (
      <ModelSetupLink
        guide={{
          kind: 'provider',
          providerId: provider.id,
          name: provider.name,
          envVar,
          keyUrl: KEY_URLS[provider.id] ?? registered?.docUrl,
        }}
      />
    ),
  };
}

/** The picker's providers with their notices, and the Mastra Gateway first, recommended. */
export function withModelSetup(
  providers: ModelPickerProvider[],
  registry: Provider[],
  platform: MastraPlatformSetup,
): ModelPickerProvider[] {
  const withNotices = providers.map(provider => {
    const notice = providerNotice(provider, registry, platform);
    if (provider.id !== GATEWAY_PROVIDER_ID) return notice ? { ...provider, notice } : provider;
    return { ...provider, name: 'Mastra Gateway', recommended: true, notice };
  });
  return [
    ...withNotices.filter(provider => provider.id === GATEWAY_PROVIDER_ID),
    ...withNotices.filter(provider => provider.id !== GATEWAY_PROVIDER_ID),
  ];
}
