import type { OAuthStartResponse, ProviderInfo } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { ListHeading } from '../list-heading';
import { providerDisplayName } from '../model-picker-catalog';
import { ProviderOAuthDialog } from '../provider-oauth-dialog';

import { ConnectedRow, ProviderIcon, ProviderRows } from '../provider-rows';
import { AddApiKeyDialog } from './add-api-key-dialog';
import { AddProviderDrawer } from './add-provider-drawer';
import { ConnectedProviderRow } from './connected-provider-row';
import type { ProviderConnection } from './connected-provider-row';
import type { ProviderCredentialActions } from './provider-actions';
import {
  CREDENTIAL_STATUS,
  SIGN_IN_EXPIRED_STATUS,
  credentialAt,
  sharedSourceStatus,
  signInExpiredAt,
} from './provider-credential';
import type { CredentialAccess, CredentialScope } from './provider-credential';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

export const ORG_SCOPE_AUDIENCE = 'Shared with every Factory in your organization.';

/** Custom endpoints the host manages: its rows and a way to add one from the drawer. */
export interface ProviderListCustomEndpoints {
  rows: ReactNode;
  empty: boolean;
  onAdd: () => void;
}

export interface ProviderListProps {
  /** The providers read (`useProvidersQuery`). Custom endpoints among them are left to `customEndpoints`. */
  providers: ProviderInfo[];
  /** Where the keys are stored and whether the viewer may change them (`credentialAccess`). */
  access: CredentialAccess;
  actions: ProviderCredentialActions;
  /** Omit when the host has no custom endpoints. */
  customEndpoints?: ProviderListCustomEndpoints;
  /**
   * Connections the host provides itself, listed first and without actions, e.g. `IncludedGatewayRow` for a host
   * that connects every agent to Mastra Gateway. Leave those providers out of `providers` so the drawer never
   * offers them.
   */
  includedRows?: ReactNode;
  /** Shown under the rows while a Mastra Gateway connection is listed, e.g. `MastraGatewayCreditsNotice`. */
  gatewayNotice?: ReactNode;
  /** How Mastra Gateway bills, in the drawer, e.g. `MastraGatewayBilling` with the host's balance. */
  gatewayBilling?: ReactNode;
}

const INCLUDED_STATUS: ProviderConnection['status'] = {
  label: 'Connected',
  tone: 'success',
  description: 'Included with Mastra',
};

/** Mastra Gateway, connected by the host for every agent: no actions, nothing to configure. */
export function IncludedGatewayRow() {
  return (
    <ConnectedRow
      icon={<ProviderIcon provider="mastra" />}
      title={providerDisplayName('mastra')}
      status={INCLUDED_STATUS}
    />
  );
}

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

export function ProviderListRoot({
  providers: allProviders,
  access,
  actions,
  customEndpoints,
  includedRows,
  gatewayNotice,
  gatewayBilling,
}: ProviderListProps) {
  const { authEnabled, orgKeyAdmin, scope, requestScope, readOnly, memberReason } = access;
  const [addOpen, setAddOpen] = useState(false);
  const [activeOAuth, setActiveOAuth] = useState<ActiveOAuthSession>();
  const [keyDialogProvider, setKeyDialogProvider] = useState<ProviderInfo>();

  // Custom endpoints have their own rows and their own form, so the built-in
  // list and its key actions never see them.
  const providers = allProviders.filter(provider => !provider.custom);
  const connections = connectedProviders(providers, scope);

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

  // Closing a sign-in drops its session on the server; nothing waits on that.
  const closeOAuth = () => {
    const flow = activeOAuth;
    setActiveOAuth(undefined);
    if (flow) void actions.cancelOAuth({ provider: flow.provider, sessionId: flow.session.sessionId }).catch(() => {});
  };

  const audience = requestScope === 'org' && !readOnly ? ORG_SCOPE_AUDIENCE : undefined;

  return (
    <div className="flex flex-col gap-1">
      <ListHeading label="Providers" description={audience}>
        <Button
          size="icon-sm"
          variant="ghost"
          tooltip="Add provider"
          disabled={readOnly}
          onClick={() => setAddOpen(true)}
        >
          <IconPlusMedium />
        </Button>
      </ListHeading>
      {connections.length === 0 && !includedRows && (customEndpoints?.empty ?? true) && (
        <Txt as="p" variant="caption" tone="muted">
          No providers yet.
        </Txt>
      )}
      <ProviderRows>
        {includedRows}
        {connections.map(connection => (
          <ConnectedProviderRow
            key={connection.provider.provider}
            connection={connection}
            requestScope={requestScope}
            disabled={readOnly}
            actions={actions}
            onUpdateKey={() => setKeyDialogProvider(connection.provider)}
            onOAuthStarted={openOAuth}
          />
        ))}
        {customEndpoints?.rows}
      </ProviderRows>
      {connections.some(connection => connection.provider.connectWithMastraAccount) && gatewayNotice}
      {memberReason && (
        <Txt as="p" variant="caption" tone="muted">
          {memberReason}
        </Txt>
      )}

      <AddProviderDrawer
        open={addOpen}
        providers={providers}
        credentialScope={scope}
        requestScope={requestScope}
        actions={actions}
        gatewayBilling={gatewayBilling}
        onOAuthStarted={openOAuth}
        onAddKey={openKeyDialog}
        onAddCustomProvider={addCustomEndpoint}
        onClose={() => setAddOpen(false)}
      />
      {keyDialogProvider && (
        <AddApiKeyDialog
          provider={keyDialogProvider}
          authEnabled={authEnabled}
          orgKeyAdmin={orgKeyAdmin}
          fixedScope={requestScope}
          onSave={actions.saveKey}
          onClose={() => setKeyDialogProvider(undefined)}
        />
      )}
      {activeOAuth && (
        <ProviderOAuthDialog
          provider={activeOAuth.provider}
          session={activeOAuth.session}
          onClose={closeOAuth}
          onComplete={() => setActiveOAuth(undefined)}
          actions={{ complete: actions.completeOAuth, poll: actions.pollOAuth }}
        />
      )}
    </div>
  );
}
