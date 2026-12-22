import type { RunErrorRecovery } from '@internal/factory-contract';
import { useContext, useState } from 'react';
import type { ReactNode } from 'react';

import { ChatModelsContext } from '../context/ChatModelsContext';
import { useSessionHost } from '../context/SessionHostContext';
import type { SessionViewer } from '../context/SessionHostContext';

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
  const activeModelId = useContext(ChatModelsContext)?.activeModelId;
  const { owner } = useChatSessionContext();
  const latestFailure = useIsLatestFailure(entryId);
  const [connected, setConnected] = useState(false);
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
  // The next run is on the session's current model, so only the latest card offers to connect that model's provider.
  const provider = latestFailure ? activeModelId?.split('/', 1)[0] : undefined;
  if (connected && latestFailure && !recoveries.includes('continue')) return <ContinueRunAction entryId={entryId} />;
  if (!provider || !slots?.ConnectProvider) return review;
  return (
    <slots.ConnectProvider
      // Another provider's half-finished connection doesn't carry over to this one.
      key={provider}
      provider={provider}
      scope={modelScope === 'factory' ? 'org' : 'user'}
      fallback={review}
      onConnected={() => setConnected(true)}
    />
  );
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
