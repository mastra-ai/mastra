import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadSettings, saveSettings } from '../../onboarding/settings.js';
import { getSuggestNextPrompt } from '../model.js';

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function settingsFile(): string {
  dir = mkdtempSync(join(tmpdir(), 'mc-suggest-next-prompt-'));
  return join(dir, 'settings.json');
}

function setPromptSuggestions(filePath: string, enabled: boolean): void {
  const settings = loadSettings(filePath);
  settings.preferences.promptSuggestions = enabled;
  saveSettings(settings, filePath);
}

describe("a run's prompt suggestion setting", () => {
  it('asks for a suggestion with the low-cost model while /settings has them on', () => {
    const filePath = settingsFile();
    setPromptSuggestions(filePath, true);

    const suggestNextPrompt = getSuggestNextPrompt(filePath);

    expect(suggestNextPrompt).toEqual({ model: expect.any(Function) });
  });

  it('follows a change in /settings on the next run, without a restart', () => {
    const filePath = settingsFile();
    setPromptSuggestions(filePath, true);
    expect(getSuggestNextPrompt(filePath)).not.toBe(false);

    setPromptSuggestions(filePath, false);
    expect(getSuggestNextPrompt(filePath)).toBe(false);

    setPromptSuggestions(filePath, true);
    expect(getSuggestNextPrompt(filePath)).not.toBe(false);
  });
});
