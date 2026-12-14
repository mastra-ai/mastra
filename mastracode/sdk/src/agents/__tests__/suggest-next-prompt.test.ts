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
  it('asks for a suggestion with the low-cost model and follows a change in /settings on the next run', () => {
    const settingsPath = settingsFile();
    setPromptSuggestions(settingsPath, true);
    expect(getSuggestNextPrompt({ promptSuggestions: true, settingsPath })).toEqual({ model: expect.any(Function) });

    setPromptSuggestions(settingsPath, false);
    expect(getSuggestNextPrompt({ promptSuggestions: true, settingsPath })).toBe(false);

    setPromptSuggestions(settingsPath, true);
    expect(getSuggestNextPrompt({ promptSuggestions: true, settingsPath })).toEqual({ model: expect.any(Function) });
  });

  it('asks for no suggestion when the host does not show them, even with /settings on', () => {
    const settingsPath = settingsFile();
    setPromptSuggestions(settingsPath, true);

    expect(getSuggestNextPrompt({ settingsPath })).toBe(false);
    expect(getSuggestNextPrompt({ promptSuggestions: false, settingsPath })).toBe(false);
  });
});
