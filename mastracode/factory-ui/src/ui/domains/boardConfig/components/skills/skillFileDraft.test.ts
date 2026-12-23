import { describe, expect, it } from 'vitest';

import {
  MAX_SKILL_FILE_LENGTH,
  MAX_SKILL_FILE_PATH_LENGTH,
  MAX_SKILL_FILES,
  MAX_SKILL_FILES_LENGTH,
  readOnlyFileProblem,
  skillFilesProblem,
} from './skillFileDraft';
import type { SkillFile } from './skillFileDraft';

const notes = (count: number, content = ''): SkillFile[] =>
  Array.from({ length: count }, (_, i) => ({ path: `references/note-${i}.md`, content }));

// Save stays enabled exactly up to the limits the server enforces, so the editor never sends a bundle it will refuse.
describe('skillFilesProblem at the server limits', () => {
  it('takes as many files as the server allows and refuses one more', () => {
    expect(skillFilesProblem(notes(MAX_SKILL_FILES))).toBeUndefined();
    expect(skillFilesProblem(notes(MAX_SKILL_FILES + 1))).toBe('A skill can have up to 50 files. Remove 1 to save.');
  });

  it('takes a file as long as the server allows and refuses a longer one', () => {
    const at = 'x'.repeat(MAX_SKILL_FILE_LENGTH);
    expect(skillFilesProblem([{ path: 'scripts/big.sh', content: at }])).toBeUndefined();
    expect(skillFilesProblem([{ path: 'scripts/big.sh', content: `${at}x` }])).toBe(
      '"scripts/big.sh" can hold up to 200,000 characters.',
    );
  });

  it('takes files that total the server limit together and refuses more', () => {
    const files = notes(5, 'x'.repeat(MAX_SKILL_FILES_LENGTH / 5));
    expect(skillFilesProblem(files)).toBeUndefined();
    files[0] = { ...files[0], content: `${files[0].content}xx` };
    expect(skillFilesProblem(files)).toBe('Files can hold up to 1,000,000 characters together. Shorten them by 2.');
  });

  it('takes a path as long as the server allows and refuses a longer one', () => {
    const at = `assets/${'a'.repeat(MAX_SKILL_FILE_PATH_LENGTH - 'assets/'.length)}`;
    expect(skillFilesProblem([{ path: at, content: '' }])).toBeUndefined();
    expect(skillFilesProblem([{ path: `${at}a`, content: '' }])).toMatch(/is longer than 512 characters\.$/);
  });

  it('refuses a file at, inside, or around a read-only file the skill keeps', () => {
    const kept = ['assets/logo.png', 'LICENSE.txt'];
    expect(readOnlyFileProblem([{ path: 'assets/notes.md', content: '' }], kept)).toBeUndefined();
    expect(readOnlyFileProblem([{ path: 'assets/logo.png', content: '' }], kept)).toBe(
      '"assets/logo.png" clashes with "assets/logo.png", which can\'t be edited here.',
    );
    expect(readOnlyFileProblem([{ path: 'assets/logo.png/a.md', content: '' }], kept)).toMatch(/clashes/);
    expect(readOnlyFileProblem([{ path: 'assets', content: '' }], kept)).toMatch(/clashes/);
  });
});
