import { describe, expect, it } from 'vitest';

import { holdsThreadNavigation } from '../transcriptKey';

describe('holdsThreadNavigation', () => {
  it('holds a draft continuing into its thread, so its header and panel show before the route changes', () => {
    expect(holdsThreadNavigation({ continuesTranscript: true })).toBe(true);
  });

  it.each([
    { navigation: 'one handing its prompt over', state: { continuesTranscript: true, handoffPrompt: 'Fix it' } },
    { navigation: 'one handing over an image-only prompt', state: { continuesTranscript: true, handoffPrompt: '' } },
    { navigation: 'a plain click', state: null },
  ])("doesn't hold $navigation", ({ state }) => {
    expect(holdsThreadNavigation(state)).toBe(false);
  });
});
