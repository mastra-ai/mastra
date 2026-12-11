import { createContext } from 'react';

import type { SessionStateSnapshot } from '../services/runtime';
import type { ChatSessionPhase } from '../services/sessionStatus';
import type { OutgoingFile, TranscriptState } from '../services/transcript';

export interface LoadMoreHistory {
  hasMore: boolean;
  isLoading: boolean;
  load?: () => void;
}

export interface ChatTranscriptApi {
  transcript: TranscriptState;
  viewerId?: string;
  busy: boolean;
  phase: ChatSessionPhase | undefined;
  /** Session metadata or the thread's first message window is still loading; locks the composer. */
  initializing: boolean;
  /** The thread's first message window is still loading or merging; the transcript is not ready to show. */
  loadingHistory: boolean;
  initialHistoryReady: boolean;
  /** Shows a message the person sent before it goes out, under `id` when given, and returns the id it shows under. */
  localUser: (text: string, steer?: boolean, files?: OutgoingFile[], id?: string) => string;
  failLocalUser: (id: string) => void;
  reset: (threadId?: string, state?: SessionStateSnapshot) => void;
  resolvePrompt: (id: string) => void;
  clearPending: () => void;
  pushNotice: (text: string, level?: 'info' | 'error') => void;
  loadMore: LoadMoreHistory;
}

export const ChatTranscriptContext = createContext<ChatTranscriptApi | null>(null);
