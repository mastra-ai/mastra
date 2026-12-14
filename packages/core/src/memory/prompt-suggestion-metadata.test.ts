import { describe, expect, it } from 'vitest';

import { setThreadPromptSuggestion } from '../agent/prompt-suggestion/generate';
import { getThreadPromptSuggestion } from './types';

const suggestion = { text: 'The 3-day one', afterMessageId: 'reply-1' };

describe('reading the suggestion saved on a thread', () => {
  it('returns the one the agent saved, beside the other Mastra metadata', () => {
    const metadata = setThreadPromptSuggestion(
      { mastra: { om: { currentTask: 'Plan Lisbon' } }, owner: 'app' },
      suggestion,
    );

    expect(getThreadPromptSuggestion(metadata)).toEqual(suggestion);
    expect(metadata).toEqual({
      owner: 'app',
      mastra: { om: { currentTask: 'Plan Lisbon' }, promptSuggestion: suggestion },
    });
  });

  it.each([
    ['no metadata', undefined],
    ['no Mastra metadata', { owner: 'app' }],
    ['no suggestion yet', { mastra: { om: {} } }],
    ['a suggestion without its text', { mastra: { promptSuggestion: { afterMessageId: 'reply-1' } } }],
    ['a suggestion without the message it follows', { mastra: { promptSuggestion: { text: 'Hi' } } }],
  ])('returns nothing for %s', (_case, metadata) => {
    expect(getThreadPromptSuggestion(metadata)).toBeUndefined();
  });
});
