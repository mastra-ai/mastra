import { useContext } from 'react';

import { ChatThinkingContext } from './ChatThinkingContext';
import type { ChatThinkingApi } from './ChatThinkingContext';

/** The thinking capability, or `undefined` when the host doesn't provide one. */
export function useOptionalChatThinking(): ChatThinkingApi | undefined {
  return useContext(ChatThinkingContext) ?? undefined;
}
