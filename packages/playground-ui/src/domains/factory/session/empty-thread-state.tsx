import type { ReactNode } from 'react';

import { useChatCommands } from './thread/chat/context/ChatCommandsContext';
import { Button } from '@/ds/components/Button';
import { Logo } from '@/ds/components/Logo';
import { Txt } from '@/ds/components/Txt';

export const emptyThreadClass =
  'flex w-full min-w-0 max-w-full flex-1 flex-col items-center justify-center px-6 py-12 text-center';

/** A new thread before its first message: a prompt and starters that fill the composer. */
export function EmptyThreadState({ details }: { /** Host facts drawn under the starters. */ details?: ReactNode }) {
  const { prefillComposer } = useChatCommands();
  return (
    <section className={emptyThreadClass} aria-labelledby="empty-thread-title">
      <Logo size="md" aria-label="Mastra Code" />
      <Txt as="h2" variant="display" tone="ink" id="empty-thread-title" wrap="balance" className="mt-6">
        What can I help you build?
      </Txt>
      <Txt variant="body-sm" tone="muted" wrap="pretty" className="mt-2 max-w-lg">
        Ask about this codebase, plan a change, or describe something that isn&apos;t working.
      </Txt>

      <div className="mt-6 flex w-full max-w-2xl flex-wrap justify-center gap-2" aria-label="Suggested prompts">
        <Button
          type="button"
          size="md"
          onClick={() => prefillComposer('Help me understand how this codebase is structured.')}
        >
          Explore this codebase
        </Button>
        <Button type="button" size="md" onClick={() => prefillComposer('Help me plan a new feature.')}>
          Plan a feature
        </Button>
        <Button
          type="button"
          size="md"
          onClick={() => prefillComposer('Review the recent changes and suggest improvements.')}
        >
          Review recent changes
        </Button>
        <Button type="button" size="md" onClick={() => prefillComposer('Help me debug an issue.')}>
          Debug an issue
        </Button>
      </div>

      {details}
    </section>
  );
}
