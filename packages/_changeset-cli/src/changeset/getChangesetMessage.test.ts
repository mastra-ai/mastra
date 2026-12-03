import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getChangesetMessage } from './getChangesetMessage.js';

vi.mock('@clack/prompts', () => ({
  confirm: vi.fn(async () => true),
  log: { error: vi.fn() },
}));

// The real handler exits the process; throwing keeps the "never returns" contract in a test.
const onCancel = vi.fn((message?: string): never => {
  throw new Error(message);
});

describe('getChangesetMessage', () => {
  let dir: string;

  // Stands in for the user's editor: a real program that receives the file path and rewrites the file.
  function useEditor(script: string) {
    const file = join(dir, 'editor.mjs');
    writeFileSync(file, script);
    vi.stubEnv('VISUAL', '');
    vi.stubEnv('EDITOR', `"${process.execPath}" "${file}"`);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'changeset-editor-'));
  });

  afterEach(() => {
    onCancel.mockClear();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns what the editor saved, without the template comments', async () => {
    useEditor(`
      import { readFileSync, writeFileSync } from 'node:fs';
      const file = process.argv[2];
      writeFileSync(file, 'Fixed the thing\\n\\nSecond paragraph\\n' + readFileSync(file, 'utf8'));
    `);

    const message = await getChangesetMessage({ '@mastra/core': 'patch' }, onCancel);

    expect(message).toBe('Fixed the thing\n\nSecond paragraph');
  });

  it('drops the template comments when the editor saves a byte order mark', async () => {
    useEditor(`
      import { readFileSync, writeFileSync } from 'node:fs';
      const file = process.argv[2];
      writeFileSync(file, '\\uFEFF' + readFileSync(file, 'utf8') + 'Fixed the thing\\n');
    `);

    const message = await getChangesetMessage({ '@mastra/core': 'patch' }, onCancel);

    expect(message).toBe('Fixed the thing');
  });

  it('shows the planned version bumps in the file the editor opens', async () => {
    const seen = join(dir, 'seen.md');
    useEditor(`
      import { copyFileSync, writeFileSync } from 'node:fs';
      copyFileSync(process.argv[2], ${JSON.stringify(seen)});
      writeFileSync(process.argv[2], 'done');
    `);

    await getChangesetMessage({ '@mastra/core': 'minor' }, onCancel);

    expect(readFileSync(seen, 'utf8')).toContain('#   @mastra/core: minor');
  });

  it('aborts when the editor is closed without a message', async () => {
    useEditor(``);

    await expect(getChangesetMessage({ '@mastra/core': 'patch' }, onCancel)).rejects.toThrow();

    expect(onCancel).toHaveBeenCalledWith(expect.stringContaining('No changeset message provided'));
  });

  it('fails when the editor exits with an error', async () => {
    useEditor(`process.exit(3);`);

    await expect(getChangesetMessage({ '@mastra/core': 'patch' }, onCancel)).rejects.toThrow(
      'Error getting changeset message',
    );
    expect(onCancel).not.toHaveBeenCalled();
  });
});
