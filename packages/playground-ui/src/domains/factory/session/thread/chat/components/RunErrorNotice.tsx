import { describeRunError } from '@internal/factory-contract';
import type { RunErrorRecovery } from '@internal/factory-contract';
import type { MastraErrorPart } from '@mastra/core/agent/message-list';
import { useContext } from 'react';
import type { ComponentType } from 'react';
import { ChatSessionContext } from '../context/ChatSessionContext';
import { ChatThreadMessagesContext } from '../context/ChatThreadMessagesContext';
import { ChangeMemoryModelAction } from './ChangeMemoryModelAction';
import { ContinueRunAction } from './ContinueRunAction';
import { NewSessionAction } from './NewSessionAction';

import { ProviderReconnectAction } from './ProviderReconnectAction';
import { RunErrorCredential } from './RunErrorCredential';
import { ChangeModelAction } from './StatusLine/ModelPicker';
import { AddGatewayCreditsAction } from '@/domains/llm/gateway-credits';
import { Button } from '@/ds/components/Button';
import { CodeBlock } from '@/ds/components/CodeBlock';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from '@/ds/components/Dialog';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';
import { formatModelName } from '@/utils/model';

const RECOVERY_ACTIONS: Record<
  RunErrorRecovery,
  ComponentType<{ entryId: string; recoveries: readonly RunErrorRecovery[] }>
> = {
  continue: ContinueRunAction,
  credentials: ProviderReconnectAction,
  credits: AddGatewayCreditsAction,
  model: ChangeModelAction,
  memory_model: ChangeMemoryModelAction,
  new_session: NewSessionAction,
};

export function RunErrorNotice({ error, entryId }: { error: MastraErrorPart['error']; entryId: string }) {
  const session = useContext(ChatSessionContext);
  const displayedThread = useContext(ChatThreadMessagesContext);
  const { title, message, recoveries, model } = describeRunError(error);
  const diagnostics = JSON.stringify(
    {
      ...error,
      entryId,
      sessionId: session?.sessionId,
      resourceId: session?.resourceId,
      threadId: displayedThread?.threadId ?? session?.sessionThreadId,
    },
    undefined,
    2,
  );
  return (
    <Notice
      variant="destructive"
      title={title}
      action={
        <>
          {recoveries.map(recovery => {
            const RecoveryAction = RECOVERY_ACTIONS[recovery];
            return <RecoveryAction key={recovery} entryId={entryId} recoveries={recoveries} />;
          })}
          <Dialog>
            <DialogTrigger
              render={
                <Button variant="ghost" size="sm" className="ms-auto">
                  Error details
                </Button>
              }
            />
            <DialogContent size="lg">
              <DialogHeader>
                <DialogTitle>Error details</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <CodeBlock code={diagnostics} lang="json" copyTooltip="Copy error details" />
              </DialogBody>
            </DialogContent>
          </Dialog>
        </>
      }
    >
      <Notice.Message>{message}</Notice.Message>
      {model && (
        <Txt variant="body-sm" tone="muted">
          Model: {formatModelName(model)}
        </Txt>
      )}
      {model && recoveries.includes('credentials') && <RunErrorCredential entryId={entryId} modelId={model} />}
    </Notice>
  );
}
