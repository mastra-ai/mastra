// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as highlighter from '../CodeEditor/highlight';
import { Code } from './code';

beforeEach(async () => {
  // Load the real grammars up front so a pass settles within one flush.
  await highlighter.highlight('const ready = true;', 'typescript');
  await highlighter.highlight('ready = True', 'python');
  vi.spyOn(highlighter, 'highlight');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function settle() {
  await act(async () => new Promise(resolve => setTimeout(resolve, 0)));
}

describe('streaming highlighting', () => {
  it('colors each delta as soon as it arrives when passes keep up with the stream', async () => {
    const { container, rerender } = render(<Code code="const value = 0;" lang="typescript" />);
    await settle();

    for (let value = 1; value <= 5; value++) {
      const code = `const value = ${value};`;
      rerender(<Code code={code} lang="typescript" />);
      await settle();
      expect(container.querySelector('code')?.textContent).toBe(code);
    }
    expect(highlighter.highlight).toHaveBeenCalledTimes(6);
  });

  it('runs one pass at a time and catches up on the latest text without delaying any text', async () => {
    const { container, rerender } = render(<Code code="const value = 0;" lang="typescript" />);
    await settle();

    // Every delta lands while the first pass is still running.
    for (let value = 1; value <= 10; value++) {
      const code = `const value = ${value};`;
      rerender(<Code code={code} lang="typescript" />);
      expect(container.querySelector('pre')?.textContent).toBe(code);
    }
    await settle();

    expect(highlighter.highlight).toHaveBeenCalledTimes(3);
    expect(highlighter.highlight).toHaveBeenLastCalledWith(
      'const value = 10;',
      'typescript',
      expect.objectContaining({ code: 'const value = 1;', lang: 'typescript' }),
    );
    expect(container.querySelector('code')?.textContent).toBe('const value = 10;');

    rerender(<Code code="const value = 10;" lang="typescript" className="re-rendered" />);
    await settle();
    expect(highlighter.highlight).toHaveBeenCalledTimes(3);
  });

  it('highlights the latest code once the language changes mid-stream', async () => {
    const { container, rerender } = render(<Code code="const value" lang="typescript" />);
    await settle();
    rerender(<Code code="const value = 1;" lang="typescript" />);
    rerender(<Code code="value = 1" lang="python" />);
    await settle();

    expect(highlighter.highlight).toHaveBeenLastCalledWith('value = 1', 'python', undefined);
    // A tree from one grammar must never seed a parse in another.
    for (const [, lang, previous] of vi.mocked(highlighter.highlight).mock.calls) {
      if (previous && 'lang' in previous) expect(previous.lang).toBe(lang);
    }
    expect(container.querySelector('code')?.textContent).toBe('value = 1');
  });

  it('hands each pass the previous one so an appending stream re-parses only its tail', async () => {
    const { container, rerender } = render(<Code code="const a" lang="typescript" />);
    await settle();
    rerender(<Code code={'const a = 1;\nconst b'} lang="typescript" />);
    await settle();

    expect(highlighter.highlight).toHaveBeenLastCalledWith(
      'const a = 1;\nconst b',
      'typescript',
      expect.objectContaining({ code: 'const a' }),
    );
    expect(container.querySelector('code')?.textContent).toBe('const a = 1;\nconst b');
  });

  it('stops highlighting once the block unmounts mid-stream', async () => {
    const { rerender, unmount } = render(<Code code="const a" lang="typescript" />);
    await settle();
    rerender(<Code code="const ab" lang="typescript" />);
    rerender(<Code code="const abc" lang="typescript" />);
    unmount();
    await settle();

    expect(highlighter.highlight).toHaveBeenCalledTimes(2);
    expect(highlighter.highlight).not.toHaveBeenCalledWith('const abc', 'typescript', expect.anything());
  });
});
