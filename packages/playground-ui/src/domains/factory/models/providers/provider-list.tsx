import type { OAuthStartResponse, ProviderInfo } from '@mastra/client-js';
import {
  useCancelProviderOAuth,
  useCompleteProviderOAuth,
  usePollProviderOAuth,
  useProvidersQuery,
} from '@mastra/react/hooks/factory';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { ListHeading } from '../list-heading';
import { ProviderOAuthDialog } from '../provider-oauth-dialog';

import { ProviderRows, ProviderRowsSkeleton } from '../provider-rows';
import { AddApiKeyDialog } from './add-api-key-dialog';
import { AddProviderDrawer } from './add-provider-drawer';
import { ConnectedProviderRow } from './connected-provider-row';
import type { ProviderConnection } from './connected-provider-row';
import { MastraGatewayCreditsNotice } from './mastra-gateway-credits-notice';
import {
  CREDENTIAL_STATUS,
  SIGN_IN_EXPIRED_LABEL,
  credentialAt,
  sharedSourceStatus,
  signInExpiredAt,
  useCredentialAccess,
} from './provider-credential';
import type { CredentialScope, ProviderAuthState } from './provider-credential';
import { Button } from '@/ds/components/Button';
import type { StatusPresentation } from '@/ds/components/StatusIndicators';
import { Txt } from '@/ds/components/Txt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

const ORG_SCOPE_AUDIENCE = 'Shared with every Factory in your organization.';

const SIGN_IN_EXPIRED_STATUS: StatusPresentation = {
  label: SIGN_IN_EXPIRED_LABEL,
  tone: 'error',
  description: 'Could not renew this sign-in. Sign in again to keep using it.',
};

/** Custom endpoints the host manages: its rows and a way to add one from the drawer. */
export interface ProviderListCustomEndpoints {
  rows: ReactNode;
  empty: boolean;
  onAdd: () => void;
}

export interface ProviderListProps {
  credentialScope: CredentialScope;
  auth: ProviderAuthState;
  /** Omit when the host has no custom endpoints. */
  customEndpoints?: ProviderListCustomEndpoints;
  /**
   * The host connects every agent to Mastra Gateway itself, so the list always
   * shows it connected, without actions, and never offers to connect it.
   */
  gatewayIncluded?: boolean;
}

const INCLUDED_GATEWAY: ProviderConnection = {
  provider: { provider: 'mastra', source: 'none', orgKey: false, connectWithMastraAccount: true },
  status: { label: 'Connected', tone: 'success', description: 'Included with Mastra' },
  credential: undefined,
  signInExpired: false,
};

interface ActiveOAuthSession {
  provider: string;
  session: OAuthStartResponse;
}

function providerConnection(provider: ProviderInfo, scope: CredentialScope): ProviderConnection | undefined {
  const credential = credentialAt(provider, scope);
  if (credential) {
    const signInExpired = signInExpiredAt(provider, scope);
    const status = signInExpired ? SIGN_IN_EXPIRED_STATUS : CREDENTIAL_STATUS[credential];
    return { provider, status, credential, signInExpired };
  }
  const sharedStatus = sharedSourceStatus(provider.source);
  return sharedStatus && { provider, status: sharedStatus, credential: undefined, signInExpired: false };
}

function connectedProviders(providers: ProviderInfo[], scope: CredentialScope): ProviderConnection[] {
  return providers
    .flatMap(provider => providerConnection(provider, scope) ?? [])
    .toSorted((left, right) => left.provider.provider.localeCompare(right.provider.provider));
}

export function ProviderList({ credentialScope, auth, customEndpoints, gatewayIncluded }: ProviderListProps) {
  const providersQuery = useProvidersQuery();
  const { authEnabled, scope, requestScope, readOnly, actionsDisabled, memberReason } = useCredentialAccess(
    credentialScope,
    auth,
  );
  const cancelOAuthMutation = useCancelProviderOAuth();
  const { mutateAsync: complete } = useCompleteProviderOAuth();
  const { mutateAsync: poll } = usePollProviderOAuth();
  const [addOpen, setAddOpen] = useState(false);
  const [activeOAuth, setActiveOAuth] = useState<ActiveOAuthSession>();
  const [keyDialogProvider, setKeyDialogProvider] = useState<ProviderInfo>();

  // Custom endpoints have their own rows and their own form, so the built-in
  // list and its key actions never see them.
  const providers = (providersQuery.data ?? []).filter(
    provider => !provider.custom && !(gatewayIncluded && provider.connectWithMastraAccount),
  );
  const connections = gatewayIncluded
    ? [INCLUDED_GATEWAY, ...connectedProviders(providers, scope)]
    : connectedProviders(providers, scope);
  const error = providersQuery.error;

  const openOAuth = (provider: string, session: OAuthStartResponse) => {
    setAddOpen(false);
    setActiveOAuth({ provider, session });
  };

  const openKeyDialog = (provider: ProviderInfo) => {
    setAddOpen(false);
    setKeyDialogProvider(provider);
  };

  const addCustomEndpoint = customEndpoints
    ? () => {
        setAddOpen(false);
        customEndpoints.onAdd();
      }
    : undefined;

  const closeOAuth = () => {
    const flow = activeOAuth;
    setActiveOAuth(undefined);
    if (flow) cancelOAuthMutation.mutate({ provider: flow.provider, sessionId: flow.session.sessionId });
  };

  const audience = requestScope === 'org' && !readOnly ? ORG_SCOPE_AUDIENCE : undefined;
  if (providersQuery.isPending) return <ProviderRowsSkeleton description={audience} />;

  return (
    <div className="flex flex-col gap-1">
      <ListHeading label="Providers" description={audience}>
        <Button
          size="icon-sm"
          variant="ghost"
          tooltip="Add provider"
          disabled={actionsDisabled}
          onClick={() => setAddOpen(true)}
        >
          <IconPlusMedium />
        </Button>
      </ListHeading>
      {connections.length === 0 && (customEndpoints?.empty ?? true) && (
        <Txt as="p" variant="caption" tone="muted">
          No providers yet.
        </Txt>
      )}
      <ProviderRows>
        {connections.map(connection => (
          <ConnectedProviderRow
            key={connection.provider.provider}
            connection={connection}
            requestScope={requestScope}
            disabled={actionsDisabled}
            onUpdateKey={() => setKeyDialogProvider(connection.provider)}
            onOAuthStarted={openOAuth}
          />
        ))}
        {customEndpoints?.rows}
      </ProviderRows>
      {/* An included Gateway's credits belong to the host, which shows them itself. */}
      {!gatewayIncluded && connections.some(connection => connection.provider.connectWithMastraAccount) && (
        <MastraGatewayCreditsNotice />
      )}
      {memberReason && (
        <Txt as="p" variant="caption" tone="muted">
          {memberReason}
        </Txt>
      )}
      {error && (
        <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
          {error.message}
        </Txt>
      )}

      <AddProviderDrawer
        open={addOpen}
        providers={providers}
        credentialScope={scope}
        requestScope={requestScope}
        onOAuthStarted={openOAuth}
        onAddKey={openKeyDialog}
        onAddCustomProvider={addCustomEndpoint}
        onClose={() => setAddOpen(false)}
      />
      {keyDialogProvider && (
        <AddApiKeyDialog
          provider={keyDialogProvider}
          authEnabled={authEnabled}
          fixedScope={requestScope}
          onClose={() => setKeyDialogProvider(undefined)}
        />
      )}
      {activeOAuth && (
        <ProviderOAuthDialog
          provider={activeOAuth.provider}
          session={activeOAuth.session}
          onClose={closeOAuth}
          onComplete={() => setActiveOAuth(undefined)}
          actions={{ complete, poll }}
        />
      )}
    </div>
  );
}
