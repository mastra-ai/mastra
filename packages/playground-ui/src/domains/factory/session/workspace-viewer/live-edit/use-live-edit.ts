import { useState } from 'react';

import type { AgentEdit, EditText } from './agent-edit';

export interface LiveEdit {
  toolCallId: string;
  text: EditText;
  typing: boolean;
}

/** An edit seen while its call ran, and the read of the file on screen when it ended. */
interface WatchedEdit {
  toolCallId: string;
  ended?: { readAt: number | undefined };
}

/**
 * The edit to draw over the file on screen. It stays after its call ends until the file is read again (`readAt`
 * moves on), so the new lines never give way to the old ones for the length of a read. An edit that ended before
 * the viewer opened is in the file already.
 */
export function useLiveEdit(edit: AgentEdit | undefined, readAt: number | undefined): LiveEdit | undefined {
  const [latest, setLatest] = useState<WatchedEdit>();
  const running = edit?.status === 'running';
  const watched = edit && latest?.toolCallId === edit.toolCallId ? latest : undefined;
  if (running && !watched) setLatest({ toolCallId: edit.toolCallId });
  if (watched && !running && !watched.ended) setLatest({ ...watched, ended: { readAt } });

  if (!edit?.text) return undefined;
  const { toolCallId, text, typing } = edit;
  if (running) return { toolCallId, text, typing };
  if (!watched || edit.status !== 'done') return undefined;
  const unread = !watched.ended || watched.ended.readAt === readAt;
  return unread ? { toolCallId, text, typing: false } : undefined;
}
