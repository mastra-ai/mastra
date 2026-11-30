import { DisclosureChevron } from '@mastra/playground-ui/components/DisclosureChevron';
import { EmptyThreadState as SharedEmptyThreadState } from '@mastra/playground-ui/domains/factory';
import { focusRing } from '@mastra/playground-ui/primitives/transitions';
import { textStyle } from '@mastra/playground-ui/primitives/text';
import { cn } from '@mastra/playground-ui/utils/cn';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';
import { Txt } from '@mastra/playground-ui/components/Txt';

export { emptyThreadClass } from '@mastra/playground-ui/domains/factory';

function FactoryMetadata({ label, value, font = 'mono' }: { label: string; value: string; font?: 'body' | 'mono' }) {
  return (
    <div className="grid min-w-0 grid-cols-[7rem_minmax(0,1fr)] gap-2">
      <dt className={textStyle({ variant: 'caption', tone: 'muted' })}>{label}</dt>
      <dd className={cn(textStyle({ variant: 'caption', tone: 'ink', font }), 'min-w-0 truncate')}>{value}</dd>
    </div>
  );
}

export function EmptyThreadState() {
  const { factoryProjectId: factoryId } = useSessionHost();
  const { data: activeFactory } = useSessionHost().data.useProject(factoryId);
  const { sessionId, resourceId, factorySessionState } = useChatSessionContext();
  if (!activeFactory) return null;

  const repository = activeFactory.repositories.find(
    repo => repo.projectRepositoryId === factorySessionState?.projectRepositoryId,
  );
  const gitBranch = repository?.gitBranch;

  return (
    <SharedEmptyThreadState
      details={
        <details className="text-muted-foreground mt-8 w-full max-w-lg min-w-0">
          <summary
            className={`hover:text-foreground flex cursor-pointer list-none items-center justify-center gap-1.5 rounded-full px-3 py-2 transition-colors [&::-webkit-details-marker]:hidden ${focusRing}`}
          >
            <Txt as="span" variant="caption">
              Working in{' '}
              <Txt as="span" variant="column" tone="ink">
                {activeFactory.name}
              </Txt>
            </Txt>
            <DisclosureChevron className="size-3.5" />
          </summary>
          <dl className="mx-auto mt-3 grid w-full min-w-0 gap-1 text-left">
            <FactoryMetadata label="Factory" value={activeFactory.name} font="body" />
            {resourceId && <FactoryMetadata label="Resource ID" value={resourceId} />}
            {gitBranch && <FactoryMetadata label="Branch" value={gitBranch} />}
            {sessionId && sessionId !== resourceId && <FactoryMetadata label="Session ID" value={sessionId} />}
          </dl>
        </details>
      }
    />
  );
}
