import { createContext } from 'react';

import type { ChatRuntimeState } from '../services/runtime';

export type ChatRuntimeApi = Omit<
  ChatRuntimeState,
  '_decodeMessageId' | '_decodeStartedAt' | '_decodeLastDeltaAt' | '_decodeHasReasoning'
> & { clearModelFallback?: () => void };

export const ChatRuntimeContext = createContext<ChatRuntimeApi | null>(null);
