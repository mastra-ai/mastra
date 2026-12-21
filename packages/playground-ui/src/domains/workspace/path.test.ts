import { describe, expect, it } from 'vitest';
import { resolveRelativePath, trimDotSlashPath, trimEdgeSlashes } from './path';

describe('resolveRelativePath', () => {
  it.each([
    ['docs/guide.md', 'img/a.png', 'docs/img/a.png'],
    ['docs/guide.md', './a.png', 'docs/a.png'],
    ['docs/guide.md', '../logo.png', 'logo.png'],
    ['README.md', 'assets/my%20logo.png?raw=1#top', 'assets/my logo.png'],
    ['docs/guide.md', 'diagram%231.png', 'docs/diagram#1.png'],
  ])('resolves %s + %s to %s', (from, link, expected) => {
    expect(resolveRelativePath(from, link)).toBe(expected);
  });

  it.each([
    'https://example.com/a.png',
    'data:image/png;base64,AA',
    '/abs.png',
    '#anchor',
    '../outside.png',
    '',
    '100%zz.png',
    'a%2F..%2F..%2Fx.png',
  ])('leaves %s alone', link => {
    expect(resolveRelativePath('README.md', link)).toBeUndefined();
  });
});

describe('workspace path trimming', () => {
  it('keeps a folder name and drops only the slashes around it', () => {
    expect(trimEdgeSlashes('/docs/guides/')).toBe('docs/guides');
    expect(trimEdgeSlashes('docs/guides')).toBe('docs/guides');
    expect(trimEdgeSlashes('./docs/')).toBe('./docs');
    expect(trimEdgeSlashes('//')).toBe('');
  });

  it('treats a leading ./ as part of the slash trim in the new-folder dialog', () => {
    expect(trimDotSlashPath('./docs/guides/')).toBe('docs/guides');
    expect(trimDotSlashPath('/docs/')).toBe('docs');
    expect(trimDotSlashPath('../docs')).toBe('../docs');
    expect(trimDotSlashPath('././docs/')).toBe('./docs');
    expect(trimDotSlashPath('./')).toBe('');
    expect(trimDotSlashPath('.../docs')).toBe('.../docs');
  });

  it('trims a very long slash run without stalling', () => {
    const slashes = '/'.repeat(100_000);
    const started = Date.now();
    expect(trimEdgeSlashes(`${slashes}docs/guides${slashes}`)).toBe('docs/guides');
    expect(trimDotSlashPath(`.${slashes}docs${slashes}`)).toBe('docs');
    expect(Date.now() - started).toBeLessThan(500);
  });
});
