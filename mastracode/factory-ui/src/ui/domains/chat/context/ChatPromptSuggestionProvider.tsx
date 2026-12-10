import { usePromptSuggestion } from '@mastra/react/hooks/agents';
import type { ReactNode } from 'react';
import { ChatPromptSuggestionContext } from '@mastra/playground-ui/domains/chat/context/chat-context';
import { useChatConnection } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatConnection';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';
import { useChatTranscript } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatTranscript';

import { createAgentControllerClient } from '../services/agentControllerClient';
import { AGENT_CONTROLLER_ID } from '../services/constants';

/**
 * Asks the session's agent for the message the person is likely to send next, each time a turn ends,
 * and hands it to the composer, which shows it as its placeholder and lets Tab accept it.
 */
export function ChatPromptSuggestionProvider({ children }: { children: ReactNode }) {
  const { sessionId, sessionEnabled, baseUrl } = useChatSessionContext();
  const { phase } = useChatTranscript();
  const { threadId } = useChatConnection();
  // Cached per session, so it only changes when the session does.
  const { session } = createAgentControllerClient({
    agentControllerId: AGENT_CONTROLLER_ID,
    sessionId,
    baseUrl,
    enabled: sessionEnabled,
  });
  const suggestion = usePromptSuggestion({
    scope: ['agent-controller-session', sessionId, threadId],
    suggest: session ? options => session.suggestNextPrompt(options) : undefined,
    isRunning: phase === 'working',
    // Only a session waiting on the person offers a next message.
    enabled: phase === 'awaiting',
  });

  return (
    <ChatPromptSuggestionContext.Provider value={suggestion?.text}>{children}</ChatPromptSuggestionContext.Provider>
  );
}
