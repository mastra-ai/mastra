import type { SessionOwnershipLock } from '@internal/factory-contract';
import { useSessionHost } from '../context/SessionHostContext';
import { useChatModelCatalog } from '../context/useChatModelCatalog';

import { isFactoryOwnedSession } from '../services/sessionPresentation';
import { TakeOwnershipDialog } from './TakeOwnershipDialog';
import { Avatar } from '@/ds/components/Avatar';
import { Txt } from '@/ds/components/Txt';

function lockReason(lock: SessionOwnershipLock, organizationKeys: boolean): string {
  switch (lock) {
    case 'card':
      return organizationKeys ? 'Card work stays on the organization’s keys' : 'Card sessions keep their owner';
    case 'slack-thread':
      return 'Slack thread sessions keep their owner';
    case 'discord-thread':
      return 'Discord thread sessions keep their owner';
    case 'side-session':
      return 'Side sessions keep their owner';
    default:
      return lock satisfies never;
  }
}

export function TeammateSessionLine() {
  const { factoryProjectId: factoryId, data } = useSessionHost();
  const { userSession: session, takeSessionOwnership } = data;
  const viewerUserId = data.viewer?.user?.userId;
  const modelScope = useChatModelCatalog()?.modelScope;
  if (!session || !viewerUserId || session.userId === viewerUserId) return null;

  const owner = session.owner;
  const canTakeOwnership = session.capabilities?.takeOwnership === true && factoryId !== undefined;
  const lock = session.capabilities?.ownershipLock;
  const steering = isFactoryOwnedSession(session)
    ? 'You’re steering the Factory’s session'
    : `You’re steering ${owner?.name ?? 'a teammate'}’s session`;

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {owner && (
        <div aria-hidden="true">
          <Avatar name={owner.name} src={owner.avatarUrl} size="xs" />
        </div>
      )}
      <Txt as="p" variant="caption" tone="muted" truncate>
        {lock ? `${steering}. ${lockReason(lock, modelScope === 'factory')}.` : steering}
      </Txt>
      {canTakeOwnership && takeSessionOwnership && (
        <TakeOwnershipDialog session={session} takeOwnership={takeSessionOwnership} />
      )}
    </div>
  );
}
