import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import type { SessionConnectProviderProps } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { providerDisplayName } from '@mastra/factory/provider-display-name';

import { ProviderConnectionDialogs } from '../../workspaces/components/ProviderConnectionDialogs';
import { useProviderConnection } from '../../workspaces/hooks/useProviderConnection';

/** Signs in to a stopped run's provider, or saves its key, without leaving the chat. */
export function ConnectProviderAction({ provider: id, scope, fallback, onConnected }: SessionConnectProviderProps) {
  const connection = useProviderConnection({ scope, onSelectionChange: selection => selection && onConnected() });
  const isWanted = (candidate: { provider: string }) => candidate.provider === id;
  const gateway = connection.gatewayProvider && isWanted(connection.gatewayProvider) && connection.gatewayProvider;
  const signIn = connection.signInProviders.find(isWanted);
  // A custom endpoint has its own form in settings.
  const apiKey = connection.keyProviders.find(candidate => isWanted(candidate) && !candidate.custom);
  const provider = gateway || signIn || apiKey;

  if (connection.isPending || !connection.canWriteAtScope || !provider) return fallback;
  if (connection.isConfigured(provider) && !connection.isSignInExpired(provider)) return fallback;

  const name = providerDisplayName(id);
  return (
    <>
      {gateway && (
        <Button size="sm" loading={connection.pending} onClick={connection.chooseGateway}>
          Connect {name}
        </Button>
      )}
      {signIn && (
        <Button size="sm" loading={connection.pending} onClick={() => connection.chooseSignInProvider(signIn)}>
          Sign in to {name}
        </Button>
      )}
      {apiKey && (
        <Button
          size="sm"
          variant={signIn ? 'ghost' : 'default'}
          disabled={connection.pending}
          onClick={() => connection.chooseKeyProvider(apiKey)}
        >
          Add {name} API key
        </Button>
      )}
      {connection.error && (
        <Txt as="p" variant="caption" tone="destructive" role="alert">
          {connection.error}
        </Txt>
      )}
      <ProviderConnectionDialogs
        keyProvider={connection.keyDialogProvider}
        oauth={connection.activeOAuth}
        authEnabled={connection.authEnabled}
        fixedScope={scope}
        onCloseKeyDialog={connection.closeKeyDialog}
        onCloseOAuth={connection.closeOAuth}
        onCompleteOAuth={connection.completeOAuth}
      />
    </>
  );
}
