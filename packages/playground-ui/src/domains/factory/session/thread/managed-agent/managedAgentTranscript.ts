import type { MastraDBMessage } from '@mastra/core/agent/message-list';

import { createInitialTranscript } from '@/domains/chat/transcript/services/transcript';
import type { NoticeEntry, TranscriptState } from '@/domains/chat/transcript/services/transcript';

/**
 * A managed-agent thread has no event stream to fold: `useChat` already keeps the
 * thread as stored messages, live parts included. The transcript is rebuilt from them.
 * A run's failure shows once: as the error part the server saved when history holds it,
 * else as the text message `useChat` builds from the run's error chunk.
 */
export function managedAgentTranscript({
  messages,
  threadId,
  running,
  notices = [],
  resolvedPrompts,
}: {
  messages: MastraDBMessage[];
  threadId?: string;
  running: boolean;
  notices?: readonly NoticeEntry[];
  resolvedPrompts?: ReadonlySet<string>;
}): TranscriptState {
  const transcript = createInitialTranscript({ messages: withoutNoticesOfSavedFailures(messages), threadId });
  const entries = resolvedPrompts?.size
    ? transcript.entries.filter(entry => !(isPrompt(entry) && resolvedPrompts.has(entry.id)))
    : transcript.entries;
  return { ...transcript, entries: [...entries, ...notices], pending: running };
}

function isPrompt(entry: TranscriptState['entries'][number]): boolean {
  return entry.kind === 'approval' || entry.kind === 'suspension';
}

// `useChat` says why a run failed as a text message with status 'error', and keeps it after history brings the saved
// failure, for apps that draw only text. Both name the run.
function withoutNoticesOfSavedFailures(messages: MastraDBMessage[]): MastraDBMessage[] {
  const savedFailures = new Set(
    messages.flatMap(message => {
      const runId = message.content.metadata?.runId;
      return typeof runId === 'string' && message.content.parts.some(part => part.type === 'error') ? [runId] : [];
    }),
  );
  if (savedFailures.size === 0) return messages;
  return messages.filter(message => {
    const runId = message.content.metadata?.runId;
    return !(message.content.metadata?.status === 'error' && typeof runId === 'string' && savedFailures.has(runId));
  });
}
