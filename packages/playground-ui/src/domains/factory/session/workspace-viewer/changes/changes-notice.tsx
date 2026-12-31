import type { WorkspaceChangePatches } from '@mastra/client-js';

import { unreadableRepositories } from './unreadable-repositories';
import { Txt } from '@/ds/components/Txt';

export function ChangesNotice({ changes }: { changes: WorkspaceChangePatches }) {
  const unreadable = unreadableRepositories(changes);
  const messages = [
    ...(unreadable.length > 0 ? [`Couldn't read changes in ${unreadable.join(', ')}`] : []),
    ...(changes.diffError ? [`Diffs unavailable: ${changes.diffError}`] : []),
  ];
  if (messages.length === 0) return null;

  return (
    <div className="border-b border-border px-3 py-2">
      {messages.map(message => (
        <Txt key={message} variant="caption" tone="destructive" wrap="anywhere">
          {message}
        </Txt>
      ))}
    </div>
  );
}
