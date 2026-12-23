import { describe, expect, it } from 'vitest';

import { continuedCardDraftId, holdsThreadNavigation } from '../transcriptKey';

describe('holdsThreadNavigation', () => {
  it.each([
    { navigation: 'a draft continuing into its thread', state: { continuesTranscript: true } },
    { navigation: "a card's draft continuing into its thread", state: { continuesTranscript: 'w1' } },
  ])('holds $navigation, so its header and panel show before the route changes', ({ state }) => {
    expect(holdsThreadNavigation(state)).toBe(true);
  });

  it.each([
    { navigation: 'one handing its prompt over', state: { continuesTranscript: 'w1', handoffPrompt: 'Fix it' } },
    { navigation: 'one handing over an image-only prompt', state: { continuesTranscript: true, handoffPrompt: '' } },
    { navigation: 'a plain click', state: null },
  ])("doesn't hold $navigation", ({ state }) => {
    expect(holdsThreadNavigation(state)).toBe(false);
  });
});

describe('continuedCardDraftId', () => {
  it("names the card whose draft a navigation continues into the card's thread", () => {
    expect(continuedCardDraftId({ continuesTranscript: 'w1', handoffPrompt: 'Fix it' })).toBe('w1');
  });

  it.each([
    { navigation: "a draft that isn't a card's", state: { continuesTranscript: true } },
    { navigation: 'a plain click', state: null },
  ])('names no card for $navigation', ({ state }) => {
    expect(continuedCardDraftId(state)).toBeUndefined();
  });
});
