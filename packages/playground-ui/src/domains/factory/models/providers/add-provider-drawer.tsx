import type { OAuthStartResponse, ProviderInfo } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { providerDisplayName } from '../model-picker-catalog';
import { CustomEndpointIcon, OptionRow, ProviderOptionRow } from '../provider-rows';
import { MastraGatewayBilling } from './mastra-gateway-billing';
import type { ProviderCredentialActions } from './provider-actions';

import {
  CREDENTIAL_LABEL,
  SCOPE_AUDIENCE,
  SHARED_SOURCE,
  SIGN_IN_EXPIRED_LABEL,
  credentialAt,
  signInExpiredAt,
  signInRequest,
} from './provider-credential';
import type { CredentialScope } from './provider-credential';
import { useSidePanelDrawer } from './use-side-panel-drawer';
import { Button } from '@/ds/components/Button';
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/ds/components/Drawer';
import { SearchInput } from '@/ds/components/SearchInput';
import { Txt } from '@/ds/components/Txt';
import { rankBySearch } from '@/lib/search/search-score';

const PROVIDER_LIST_CLASS = 'border-border divide-border min-h-0 divide-y overflow-y-auto rounded-lg border';

function isGateway(provider: ProviderInfo): boolean {
  return provider.connectWithMastraAccount === true;
}

function takesApiKey(provider: ProviderInfo): boolean {
  // Custom endpoints are added through their own form, never by pasting a key.
  return provider.source !== 'deployment' && !isGateway(provider) && !provider.custom;
}

function connectionLabel(provider: ProviderInfo, scope: CredentialScope): string | undefined {
  if (signInExpiredAt(provider, scope)) return SIGN_IN_EXPIRED_LABEL;
  const credential = credentialAt(provider, scope);
  if (credential) return CREDENTIAL_LABEL[credential];
  return SHARED_SOURCE[provider.source]?.label;
}

function emptyMessage(search: string): string {
  const trimmed = search.trim();
  return trimmed ? `No providers match “${trimmed}”.` : 'No providers offer sign-in.';
}

/** The writes the drawer makes: starting a sign-in, and connecting Mastra Gateway. */
export type AddProviderActions = Pick<ProviderCredentialActions, 'startOAuth' | 'connectGateway'>;

export function AddProviderDrawer({
  open,
  providers,
  credentialScope,
  requestScope,
  actions,
  gatewayBilling,
  onOAuthStarted,
  onAddKey,
  onAddCustomProvider,
  onClose,
}: {
  open: boolean;
  providers: ProviderInfo[];
  credentialScope: CredentialScope;
  requestScope: CredentialScope | undefined;
  actions: AddProviderActions;
  /** How Mastra Gateway bills, under its name: e.g. `MastraGatewayBilling` with the balance the host read. */
  gatewayBilling?: ReactNode;
  onOAuthStarted: (provider: string, session: OAuthStartResponse) => void;
  onAddKey: (provider: ProviderInfo) => void;
  /** Omit when the host has no custom endpoints. */
  onAddCustomProvider?: () => void;
  onClose: () => void;
}) {
  const sidePanel = useSidePanelDrawer();
  // The provider whose sign-in or connection is starting, and why the last attempt failed.
  const [startingProvider, setStartingProvider] = useState<string>();
  const [startError, setStartError] = useState<string>();
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const sorted = providers.toSorted(
    (left, right) => Number(isGateway(right)) - Number(isGateway(left)) || left.provider.localeCompare(right.provider),
  );
  const gateway = query ? undefined : sorted.find(isGateway);
  const signInProviders = sorted.filter(provider => provider.oauth?.supported === true);
  const shown = query
    ? rankBySearch(
        sorted,
        query,
        provider => providerDisplayName(provider.provider),
        provider => [provider.provider],
      )
    : signInProviders;
  const keyOnlyCount = providers.filter(provider => provider.oauth?.supported !== true && takesApiKey(provider)).length;

  /** Runs one way to connect. Each attempt shows its own error, not one left over from another attempt. */
  const start = async <T,>(provider: ProviderInfo, write: () => Promise<T>, onStarted: (result: T) => void) => {
    setStartError(undefined);
    setStartingProvider(provider.provider);
    try {
      const result = await write();
      setStartingProvider(undefined);
      onStarted(result);
    } catch (error) {
      setStartingProvider(undefined);
      setStartError(error instanceof Error ? error.message : String(error));
    }
  };

  const signIn = (provider: ProviderInfo) =>
    void start(
      provider,
      () => actions.startOAuth(signInRequest(provider, requestScope)),
      session => onOAuthStarted(provider.provider, session),
    );

  const connectGateway = (provider: ProviderInfo) =>
    void start(provider, () => actions.connectGateway({ scope: requestScope }), onClose);

  const closeUnlessStarting = (nextOpen: boolean) => {
    if (!nextOpen && startingProvider === undefined) onClose();
  };

  const resetOnceHidden = (nextOpen: boolean) => {
    if (nextOpen) return;
    setSearch('');
    setStartError(undefined);
  };

  return (
    <Drawer {...sidePanel} open={open} onOpenChange={closeUnlessStarting} onOpenChangeComplete={resetOnceHidden}>
      <DrawerContent aria-busy={startingProvider !== undefined || undefined}>
        <DrawerHeader>
          <DrawerTitle>Add provider</DrawerTitle>
          <DrawerDescription>
            Sign in with a subscription or paste an API key. {SCOPE_AUDIENCE[credentialScope]}
          </DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          {/* Fills the body so the search stays put and the provider lists scroll under it. */}
          <div className="flex h-full flex-col gap-3">
            <SearchInput
              label="Search providers"
              className="flex-none"
              placeholder={`Search ${providers.length} providers`}
              value={search}
              onValueChange={setSearch}
            />
            {gateway && (
              <>
                <Txt as="p" variant="caption" tone="muted">
                  Recommended
                </Txt>
                <ul className={PROVIDER_LIST_CLASS}>
                  <AddProviderRow
                    provider={gateway}
                    credentialScope={credentialScope}
                    startingProvider={startingProvider}
                    gatewayBilling={gatewayBilling}
                    onSignIn={signIn}
                    onConnectGateway={connectGateway}
                    onAddKey={onAddKey}
                  />
                </ul>
              </>
            )}
            <Txt as="p" variant="caption" tone="muted">
              {query ? `${shown.length} of ${providers.length} providers` : 'Sign in with a subscription'}
            </Txt>
            {shown.length === 0 ? (
              <Txt as="p" variant="caption" align="center" className="my-4">
                {emptyMessage(search)}
              </Txt>
            ) : (
              <ul className={PROVIDER_LIST_CLASS}>
                {shown.map(provider => (
                  <AddProviderRow
                    key={provider.provider}
                    provider={provider}
                    credentialScope={credentialScope}
                    startingProvider={startingProvider}
                    gatewayBilling={gatewayBilling}
                    onSignIn={signIn}
                    onConnectGateway={connectGateway}
                    onAddKey={onAddKey}
                  />
                ))}
              </ul>
            )}
            {!query && keyOnlyCount > 0 && (
              <Txt as="p" variant="caption" tone="muted">
                {keyOnlyCount} more take an API key. Type to find one.
              </Txt>
            )}
            {/* Outside the searched list: the way out when no provider matches. */}
            {onAddCustomProvider && (
              <ul className="shrink-0 rounded-lg border border-border">
                <OptionRow icon={<CustomEndpointIcon />} title="Custom endpoint" detail="Any OpenAI-compatible API">
                  <Button
                    size="sm"
                    aria-label="Add a custom endpoint"
                    disabled={startingProvider !== undefined}
                    onClick={onAddCustomProvider}
                  >
                    Add
                  </Button>
                </OptionRow>
              </ul>
            )}
            {startError && (
              <Txt as="p" variant="caption" tone="destructive" role="alert">
                {startError}
              </Txt>
            )}
          </div>
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}

function AddProviderRow({
  provider,
  credentialScope,
  startingProvider,
  gatewayBilling,
  onSignIn,
  onConnectGateway,
  onAddKey,
}: {
  provider: ProviderInfo;
  credentialScope: CredentialScope;
  startingProvider: string | undefined;
  gatewayBilling: ReactNode;
  onSignIn: (provider: ProviderInfo) => void;
  onConnectGateway: (provider: ProviderInfo) => void;
  onAddKey: (provider: ProviderInfo) => void;
}) {
  const displayName = providerDisplayName(provider.provider);
  const label =
    connectionLabel(provider, credentialScope) ??
    (isGateway(provider) ? (gatewayBilling ?? <MastraGatewayBilling />) : undefined);
  const starting = startingProvider !== undefined;
  return (
    <ProviderOptionRow provider={provider.provider} label={label}>
      {takesApiKey(provider) && (
        <Button
          size="sm"
          aria-label={`Add API key for ${displayName}`}
          disabled={starting}
          onClick={() => onAddKey(provider)}
        >
          API key
        </Button>
      )}
      {isGateway(provider) && !credentialAt(provider, credentialScope) && (
        <Button
          size="sm"
          variant="primary"
          aria-label={`Connect ${displayName}`}
          disabled={starting}
          onClick={() => onConnectGateway(provider)}
          loading={startingProvider === provider.provider}
        >
          Connect
        </Button>
      )}
      {provider.oauth?.supported === true && (
        <Button
          size="sm"
          variant="primary"
          aria-label={`Sign in to ${displayName}`}
          disabled={starting}
          onClick={() => onSignIn(provider)}
          loading={startingProvider === provider.provider}
        >
          Sign in
        </Button>
      )}
    </ProviderOptionRow>
  );
}
