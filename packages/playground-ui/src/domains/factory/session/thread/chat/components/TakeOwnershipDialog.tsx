import type { FactoryUserSession } from '@mastra/client-js';
import { useState } from 'react';
import type { SessionHostData } from '../context/SessionHostContext';

import { useChatTranscript } from '../context/useChatTranscript';
import { TakeoverBillingMessage } from './TakeoverBillingMessage';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { toast } from '@/ds/components/Toaster';

export function TakeOwnershipDialog({
  session,
  takeOwnership,
}: {
  session: FactoryUserSession;
  takeOwnership: NonNullable<SessionHostData['takeSessionOwnership']>;
}) {
  const { busy } = useChatTranscript();
  const [taking, setTaking] = useState(false);
  const ownerLabel = session.owner?.name ?? 'a teammate';

  const take = async () => {
    setTaking(true);
    try {
      await takeOwnership({ sessionId: session.sessionId, expectedOwnerId: session.userId });
      toast('You own this session now');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to take ownership');
    } finally {
      setTaking(false);
    }
  };

  return (
    <AlertDialog>
      <AlertDialog.Trigger
        render={
          <Button type="button" variant="ghost" size="sm" className="ml-auto shrink-0" loading={taking}>
            Take ownership
          </Button>
        }
      />
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>Take {ownerLabel}’s session?</AlertDialog.Title>
          <AlertDialog.Description>
            <TakeoverBillingMessage ownerLabel={ownerLabel} />
            {busy && ' The running agent stops.'}
          </AlertDialog.Description>
        </AlertDialog.Header>
        <AlertDialog.Footer>
          <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
          <AlertDialog.Action onClick={() => void take()}>Take ownership</AlertDialog.Action>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>
  );
}
