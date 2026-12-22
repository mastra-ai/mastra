import type { RunErrorRecovery } from '@internal/factory-contract';
import { useContext, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';

import { ChatConnectionContext } from '../context/ChatConnectionContext';
import { ChatModelsContext } from '../context/ChatModelsContext';
import { ChatTranscriptContext } from '../context/ChatTranscriptContext';
import { useSessionHost } from '../context/SessionHostContext';
import type { SessionConnectProviderProps, SessionViewer } from '../context/SessionHostContext';

import { useChatModelCatalog, useChatModelFactoryId } from '../context/useChatModelCatalog';
import { useChatSessionContext } from '../context/useChatSessionContext';
import { useIsLatestFailure } from '../hooks/useIsLatestFailure';
import type { ThreadOwner } from '../services/reply-credential';
import { isFactoryOwnedSession } from '../services/sessionPresentation';
import { sessionDefaultsAnchor } from '../services/sessionSettings';
import { ContinueRunAction } from './ContinueRunAction';
import { Button } from '@/ds/components/Button';
import { IconArrowRight } from '@/ds/icons/central/IconArrowRight';

/** Whoever's personal credentials the session runs on, when that isn't the viewer. */
function otherPayingForSession(
  modelScope: 'factory' | 'user' | undefined,
  owner: ThreadOwner | undefined,
  auth: SessionViewer | undefined,
): ThreadOwner | undefined {
  if (modelScope !== 'user' || !owner || !auth?.authEnabled) return undefined;
  if (owner.id === auth.user?.userId) return undefined;
  return owner;
}

/** The way to fix a run its credentials stopped: connect the provider here, or go where that is decided. */
export function ProviderReconnectAction({
  entryId,
  recoveries,
}: {
  entryId: string;
  recoveries: readonly RunErrorRecovery[];
}) {
  const { links, data, slots } = useSessionHost();
  const factoryId = useChatModelFactoryId();
  const catalog = useChatModelCatalog();
  const threadModelId = useThreadModelId();
  const { owner } = useChatSessionContext();
  const latestFailure = useIsLatestFailure(entryId);
  const { viewer } = data;
  if (!factoryId || !catalog || !viewer) return null;
  const { modelScope } = catalog;

  const other = otherPayingForSession(modelScope, owner, viewer);
  // Nobody can sign in as the Factory: which credentials its sessions run on is the routing's call.
  if (other && isFactoryOwnedSession({ userId: other.id })) {
    return <SettingsLink href={links.settings('models')}>Review model routing</SettingsLink>;
  }
  if (other) return <span>{other.name ?? 'The session owner'} needs to reconnect</span>;

  const review = (
    <SettingsLink href={links.settings('models', sessionDefaultsAnchor(modelScope))}>Review credentials</SettingsLink>
  );
  // A failed catalog read leaves the payer unknown, and a guess could save the credential where the run never looks.
  const payerKnown = modelScope !== undefined || !viewer.authEnabled;
  // The memory model's provider isn't known here, and connecting the chat's wouldn't fix it.
  const memoryModelFailed = recoveries.includes('memory_model');
  // The next run is on the thread's current model, so only the latest card offers to connect that model's provider.
  const provider = latestFailure && payerKnown && !memoryModelFailed ? threadModelId?.split('/', 1)[0] : undefined;
  if (!provider || !slots?.ConnectProvider) return review;
  const scope = modelScope === 'factory' ? 'org' : 'user';
  return (
    <ConnectThenContinue
      // A half-finished connection, or a finished one, doesn't carry over to another provider or payer.
      key={`${scope}:${provider}`}
      ConnectProvider={slots.ConnectProvider}
      provider={provider}
      scope={scope}
      fallback={review}
      // The card already offers Continue when the error itself does.
      continuation={recoveries.includes('continue') ? undefined : <ContinueRunAction entryId={entryId} />}
    />
  );
}

/** The model the displayed thread runs on. The session's state is read for its primary thread only. */
function useThreadModelId(): string | undefined {
  const models = useContext(ChatModelsContext);
  const stateThreadId = useContext(ChatConnectionContext)?.state?.threadId;
  const threadId = useContext(ChatTranscriptContext)?.transcript.threadId;
  if (models?.selectedPack) return models.activeModelId;
  return threadId !== undefined && threadId === stateThreadId ? models?.activeModelId : undefined;
}

function ConnectThenContinue({
  ConnectProvider,
  continuation,
  ...connect
}: Omit<SessionConnectProviderProps, 'onConnected'> & {
  ConnectProvider: ComponentType<SessionConnectProviderProps>;
  continuation: ReactNode;
}) {
  const [connected, setConnected] = useState(false);
  if (connected && continuation) return continuation;
  return <ConnectProvider {...connect} onConnected={() => setConnected(true)} />;
}

function SettingsLink({ href, children }: { href: string; children: ReactNode }) {
  const { LinkComponent } = useSessionHost();
  return (
    <Button
      variant="ghost"
      size="sm"
      render={<LinkComponent href={href} returnHere />}
      iconEnd={<IconArrowRight aria-hidden="true" />}
    >
      {children}
    </Button>
  );
}
