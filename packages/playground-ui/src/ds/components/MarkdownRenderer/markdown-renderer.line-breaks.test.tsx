// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MarkdownDiff } from '../MarkdownDiff';
import { TooltipProvider } from '../Tooltip';
import { MarkdownRenderer } from './markdown-renderer';
import type { MarkdownRendererProps } from './markdown-renderer';
import { remarkKnowledgeChatLinks } from '@/domains/knowledge/lib/remarkKnowledgeLinks';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The lines a browser draws: a `<br>` starts one, and every other run of white space is one space. */
function drawnLines(element: Element | null): string[] {
  const text = (node: Node): string =>
    node.nodeName === 'BR'
      ? '\u2028'
      : node.nodeType === Node.TEXT_NODE
        ? (node.textContent ?? '').replace(/\s+/g, ' ')
        : [...node.childNodes].map(text).join('');

  return element
    ? text(element)
        .split('\u2028')
        .map(line => line.trim())
    : [];
}

function draw(markdown: string, props: Omit<MarkdownRendererProps, 'children'> = {}) {
  const ui = (text: string) => (
    <TooltipProvider>
      <MarkdownRenderer {...props}>{text}</MarkdownRenderer>
    </TooltipProvider>
  );
  const { container, rerender } = render(ui(markdown));

  return { container, write: (text: string) => rerender(ui(text)) };
}

describe('MarkdownRenderer line breaks', () => {
  describe('when the text is a message', () => {
    it.each([
      ['a paragraph', 'Dropped on Intake.\nKept on Review.', 'p', ['Dropped on Intake.', 'Kept on Review.']],
      ['a tight list item', '- **Labels**\n  Dropped on Intake\n- Tests', 'li', ['Labels', 'Dropped on Intake']],
      ['bold text', '**one\ntwo**', 'strong', ['one', 'two']],
      ['a quote', '> one\n> two', 'blockquote', ['one', 'two']],
      ['a tag shown as text', '<task>\nfix it\n</task>', '.mastra-markdown', ['<task>', 'fix it', '</task>']],
    ])('keeps the two sides of a single newline on their own lines in %s', (_, markdown, selector, lines) => {
      const { container } = draw(markdown);

      expect(drawnLines(container.querySelector(selector))).toEqual(lines);
    });

    it('leaves code to its own lines', () => {
      const { container } = draw('```\none\ntwo\n```\n\nRun `npm\ni` now');

      expect(container.querySelector('pre')?.textContent).toBe('one\ntwo');
      expect(container.querySelector('p code')?.textContent).toBe('npm i');
      expect(container.querySelector('br')).toBeNull();
    });

    it('still links a Knowledge page whose reference runs over two lines', () => {
      const { container } = draw('- see [[docs#a|the\n  guide]]\n- next', {
        remarkPlugins: [remarkKnowledgeChatLinks],
      });

      expect(container.querySelector('[data-knowledge-ref="docs#a"]')).not.toBeNull();
    });

    it('keeps the lines of an instruction someone changed', () => {
      const { container } = render(<MarkdownDiff before={'Say hello\nthen ask'} after={'Say hello\nthen wait'} />);

      expect(drawnLines(container.querySelector('p'))).toEqual(['Say hello', 'then Removed: ask Added: wait']);
    });
  });

  describe('when the text is hard-wrapped', () => {
    const FILE = 'Read the whole diff before\nwriting a comment.\n\n- Run the tests the\n  change touches.\n- Report.';

    it('joins the lines of a paragraph and of a list item', () => {
      const { container } = draw(FILE, { hardWrapped: true });

      expect(drawnLines(container.querySelector('p'))).toEqual(['Read the whole diff before writing a comment.']);
      expect(drawnLines(container.querySelector('li'))).toEqual(['Run the tests the change touches.']);
    });

    it.each([
      ['two spaces', 'one  \ntwo'],
      ['a backslash', 'one\\\ntwo'],
    ])('still breaks where the author asked for it with %s', (_, markdown) => {
      const { container } = draw(markdown, { hardWrapped: true });

      expect(drawnLines(container.querySelector('p'))).toEqual(['one', 'two']);
    });
  });

  describe('when a reply streams in', () => {
    it('keeps the words already landing in place when a second line starts under them', () => {
      vi.useFakeTimers();
      const { container, write } = draw('- one two', { streaming: true });
      const words = () => [...container.querySelectorAll('li span')];
      const arriving = () => [...container.querySelectorAll('.mastra-arriving')].map(word => word.textContent);

      write('- one two three four');
      const landing = words();
      expect(arriving()).toEqual(['four']);

      write('- one two three four\n  five');

      expect(drawnLines(container.querySelector('li'))).toEqual(['one two three four', 'five']);
      expect(landing).toHaveLength(4);
      expect(landing.every((word, index) => word === words()[index])).toBe(true);
      expect(arriving()).toEqual(['four', 'five']);
    });
  });

  it('never lets the stylesheet draw a newline of the source on top of its break', () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'markdown-renderer.css'), 'utf8');
    const keepsNewlines = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, , body = '']) => /white-space:\s*(pre|break-spaces)/.test(body))
      .map(([, selector = '']) => selector.trim());

    expect(keepsNewlines.filter(selector => !selector.endsWith('code'))).toEqual([]);
  });
});
