/**
 * Prompt suggestions demo: after a reply, the agent guesses the user's next message.
 *
 * Run with (needs ANTHROPIC_API_KEY in examples/agent/.env):
 *   pnpm --dir examples/agent prompt-suggestion
 *
 * The run's stream ends as soon as the reply does. The suggestion arrives a moment later,
 * three ways: the `onPromptSuggestion` callback, a `data-prompt-suggestion` chunk on the
 * thread subscription, and `thread.metadata.mastra.promptSuggestion` for a reopened chat.
 */
import { setTimeout } from 'node:timers/promises';
import { Agent } from '@mastra/core/agent';
import type { PromptSuggestion } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { getThreadPromptSuggestion } from '@mastra/core/memory';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';

const THREAD_ID = 'demo-thread';
const RESOURCE_ID = 'demo-user';

const memory = new Memory();

const chef = new Agent({
  id: 'chef',
  name: 'Chef',
  instructions: 'You are a friendly chef. Keep answers under 80 words.',
  model: 'anthropic/claude-haiku-5-5',
  memory,
  // Lets the agent suggest. A low-cost model from the agent's provider writes the suggestion.
  promptSuggestions: true,
});

new Mastra({
  agents: { chef },
  storage: new LibSQLStore({ id: 'prompt-suggestion-demo', url: ':memory:' }),
  logger: false,
});

// 1. A chat UI watches the thread, so the suggestion reaches it after the run's stream has closed.
const subscription = await chef.subscribeToThread({ threadId: THREAD_ID, resourceId: RESOURCE_ID });
const pushed = (async () => {
  for await (const chunk of subscription.stream) {
    if (chunk.type === 'data-prompt-suggestion') return chunk.data.text;
  }
})();

// 2. Server code can take it from a callback instead.
const { promise: called, resolve } = Promise.withResolvers<PromptSuggestion>();

const result = await chef.stream('I have eggs, spinach and feta. What can I cook tonight?', {
  memory: { thread: THREAD_ID, resource: RESOURCE_ID, onPromptSuggestion: resolve },
  // This run wants a suggestion. Runs that leave it out make no extra model call.
  promptSuggestion: true,
});

process.stdout.write('Chef: ');
for await (const part of result.fullStream) {
  if (part.type === 'text-delta') process.stdout.write(part.payload.text);
  if (part.type === 'error') throw part.payload.error;
}
console.log('\n\n[reply finished, the suggestion is being written]\n');

const suggestion = await Promise.race([called, setTimeout(20_000, undefined)]);
if (!suggestion) {
  console.log('No suggestion: the model judged the conversation finished.');
  process.exit(0);
}
console.log('onPromptSuggestion   ', suggestion.text);
console.log('thread subscription  ', await pushed);
subscription.unsubscribe();

// 3. A reopened conversation reads the saved one and makes no model call.
const thread = await memory.getThreadById({ threadId: THREAD_ID });
console.log('saved on the thread  ', getThreadPromptSuggestion(thread?.metadata)?.text);
