import { Agent } from '@mastra/core/agent';
import { CompositeVoice, DefaultVoice } from '@mastra/core/voice';
import type { OpenAIRealtimeVoice } from '@mastra/voice-openai-realtime';

declare const realtime: OpenAIRealtimeVoice;

const agentBase = {
  id: 'voice-agent',
  name: 'Voice Agent',
  instructions: 'You are a voice assistant.',
  model: 'openai/gpt-6.1-sol',
} as const;

// Bundler resolution accepts directory imports in declarations that NodeNext rejects (#32980).
const voice = new CompositeVoice({ realtime });
new Agent({ ...agentBase, voice });
new Agent({ ...agentBase, voice: new DefaultVoice() });

voice.on('writing', ({ text, role }) => {
  const payload: { text: string; role: 'assistant' | 'user' } = { text, role };
  // @ts-expect-error Writing event text must not degrade to any.
  const invalidText: number = text;
  return payload;
});
