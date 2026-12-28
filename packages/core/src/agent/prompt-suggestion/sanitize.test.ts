import { describe, expect, it } from 'vitest';
import { sanitizePromptSuggestion } from './sanitize';

describe('sanitizePromptSuggestion', () => {
  it('keeps a plain suggestion as the model wrote it', () => {
    expect(sanitizePromptSuggestion('Run the tests', 200)).toBe('Run the tests');
  });

  it('takes the first line and drops labels, quotes and extra spaces', () => {
    expect(sanitizePromptSuggestion('\n  User: "Yes,   the 3-day one"\nThat is my guess.', 200)).toBe(
      'Yes, the 3-day one',
    );
    expect(sanitizePromptSuggestion('Suggested message - “Ship it”', 200)).toBe('Ship it');
    expect(sanitizePromptSuggestion('`git push`', 200)).toBe('git push');
    expect(sanitizePromptSuggestion('User-facing strings too', 200)).toBe('User-facing strings too');
    expect(sanitizePromptSuggestion('Me-time ideas please', 200)).toBe('Me-time ideas please');
  });

  it('leaves out reasoning the model wrote into its answer', () => {
    expect(sanitizePromptSuggestion('<think>\nThey want 3 days.\n</think>\n\nThe 3-day one', 200)).toBe(
      'The 3-day one',
    );
    // Some chat templates add the opening tag themselves.
    expect(sanitizePromptSuggestion('They want 3 days.\n</think>\nThe 3-day one', 200)).toBe('The 3-day one');
    expect(sanitizePromptSuggestion('<think>They want 3 days, so', 200)).toBeNull();
  });

  it('leaves out characters that would act on a terminal or disguise the text', () => {
    expect(sanitizePromptSuggestion('Run the tests\x1b[2J\x1b[H now', 200)).toBe('Run the tests now');
    expect(sanitizePromptSuggestion('\x1b]0;title\x07\x1b[1mShip it\x1b[0m\x07', 200)).toBe('Ship it');
    expect(sanitizePromptSuggestion('Delete \u202egpj.exe', 200)).toBe('Delete gpj.exe');
    expect(sanitizePromptSuggestion('Ship\u200b it\ufeff \u{e0041}\u{e0042}now', 200)).toBe('Ship it now');
    expect(sanitizePromptSuggestion('Ship it 👩‍💻', 200)).toBe('Ship it 👩‍💻');
  });

  it('returns null when the model says no message is likely', () => {
    expect(sanitizePromptSuggestion('NONE', 200)).toBeNull();
    expect(sanitizePromptSuggestion('none.', 200)).toBeNull();
    expect(sanitizePromptSuggestion('"NONE"', 200)).toBeNull();
    expect(sanitizePromptSuggestion('   \n ', 200)).toBeNull();
  });

  it('drops a suggestion longer than the limit instead of cutting it', () => {
    expect(sanitizePromptSuggestion('Add a retry to the upload step', 20)).toBeNull();
    expect(sanitizePromptSuggestion('Add a retry', 20)).toBe('Add a retry');
  });
});
