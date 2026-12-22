import type { QueryClient } from '@tanstack/react-query';
import type { TranscriptState } from '@/domains/chat/transcript/services/transcript';

const PREVIEWS = ['managed-agent-session', 'previews'] as const;
const MAX_RECENT_THREADS = 5;
const MAX_PREVIEW_MESSAGES = 40;

interface ThreadPreview {
  key: string;
  transcript: TranscriptState;
}

export function readThreadPreview(client: QueryClient, key: string) {
  return client.getQueryData<ThreadPreview[]>(PREVIEWS)?.find(preview => preview.key === key)?.transcript;
}

/** A local prompt has no stored thread yet. Approvals and suspensions belong to the live subscription. */
function messagePreview(key: string, transcript: TranscriptState): ThreadPreview | undefined {
  const { threadId } = transcript;
  const entries = transcript.entries
    .filter(entry => entry.kind === 'message' && entry.message.threadId === threadId)
    .slice(-MAX_PREVIEW_MESSAGES);
  if (!entries.length) return undefined;
  return { key, transcript: { threadId, entries, tasks: [], pending: false } };
}

export function saveThreadPreview(client: QueryClient, key: string, transcript?: TranscriptState) {
  const next = transcript && messagePreview(key, transcript);
  const previous = client.getQueryData<ThreadPreview[]>(PREVIEWS) ?? [];
  const others = previous.filter(preview => preview.key !== key);
  if (!next && others.length === previous.length) return;
  client.setQueryData(PREVIEWS, next ? [next, ...others].slice(0, MAX_RECENT_THREADS) : others);
}
