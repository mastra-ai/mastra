// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ArrivalScope } from '../Arrival';
import { TooltipProvider } from '../Tooltip';
import { MarkdownRenderer } from './markdown-renderer';
import { useRevealedText } from './use-reveal';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** All three need fake timers, which stand in for the frame clock. */
const frames = (until: () => boolean) => {
  for (let frame = 0; frame < 400 && !until(); frame++) {
    act(() => void vi.advanceTimersByTime(16));
  }
};

const settle = () => frames(() => false);

/** A reply arriving: paced by its owner, exactly as a transcript paces one. */
function Streamed({ text, streaming = true }: { text: string; streaming?: boolean }) {
  const shown = useRevealedText(text, streaming);

  return <MarkdownRenderer streaming={streaming || shown !== text}>{shown}</MarkdownRenderer>;
}
const arrive = (container: HTMLElement, text: string) => frames(() => !!container.textContent?.endsWith(text));

describe('MarkdownRenderer', () => {
  it('renders fenced code blocks through the shared Code renderer', async () => {
    render(
      <TooltipProvider>
        <MarkdownRenderer>{'```typescript\nconst ok = true;\n```'}</MarkdownRenderer>
      </TooltipProvider>,
    );

    await waitFor(() => expect(screen.getByText('const').className).toBe('syntax-keyword'));

    expect(screen.getByText('const').closest('pre')).not.toBeNull();
  });

  it('highlights a fence in the language it named', async () => {
    render(
      <TooltipProvider>
        <MarkdownRenderer>{'```python\ndef ok():\n    pass\n```'}</MarkdownRenderer>
      </TooltipProvider>,
    );

    // `def` is only a keyword in Python; read as TypeScript it would be a plain name.
    await waitFor(() => expect(screen.getByText('def').className).toBe('syntax-keyword'));
  });

  it('shows a fence that names no language as plain text', () => {
    const { container } = render(
      <TooltipProvider>
        <MarkdownRenderer>{'```\nconst ok = true;\n```'}</MarkdownRenderer>
      </TooltipProvider>,
    );

    expect(container.textContent).toContain('const ok = true;');
    expect(container.querySelector('[class^="syntax-"]')).toBeNull();
  });

  it('keeps every line of a fenced block, dropping only the trailing break', async () => {
    const { container } = render(
      <TooltipProvider>
        <MarkdownRenderer>{'```typescript\nconst a = 1;\nconst b = 2;\n```'}</MarkdownRenderer>
      </TooltipProvider>,
    );

    await waitFor(() =>
      expect(screen.getAllByText('const').map(token => token.className)).toEqual(['syntax-keyword', 'syntax-keyword']),
    );

    expect(container.querySelector('pre')?.textContent).toBe('const a = 1;\nconst b = 2;');
  });

  it('understands the GitHub flavour of markdown', () => {
    const { container } = render(<MarkdownRenderer>{'~~gone~~'}</MarkdownRenderer>);

    expect(container.querySelector('del')).toBeTruthy();
  });

  it('names itself so a host stylesheet can reach its markup', () => {
    const { container } = render(<MarkdownRenderer>{'Hello'}</MarkdownRenderer>);

    expect(container.querySelector('.mastra-markdown')).toBeTruthy();
  });

  it('turns escaped newlines into real ones when that is all the text has', () => {
    const { container } = render(<MarkdownRenderer>{'first\\nsecond'}</MarkdownRenderer>);

    // A real line break, not the two characters that stood in for one.
    expect(container.textContent).toBe('first\nsecond');
    expect(container.textContent).not.toContain('\\n');
  });

  it('leaves a half-written marker alone once the reply is whole', () => {
    render(<MarkdownRenderer>{'a **bold'}</MarkdownRenderer>);

    expect(screen.getByText(/a \*\*bold/)).toBeTruthy();
    expect(document.querySelector('strong')).toBeNull();
  });

  it('renders inline code as a plain non-copyable <code> element', () => {
    render(
      <TooltipProvider>
        <MarkdownRenderer>{'Use the `MASTRA_API_KEY` env var.'}</MarkdownRenderer>
      </TooltipProvider>,
    );

    const inline = screen.getByText('MASTRA_API_KEY');

    expect(inline.tagName).toBe('CODE');
    expect(inline.closest('pre')).toBeNull();
    expect(inline.querySelector('[class^="syntax-"]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy to clipboard' })).toBeNull();
  });

  it('opens external links in a new tab without granting opener access', () => {
    render(<MarkdownRenderer>{'[Authorize Gmail](https://connect.composio.dev/link)'}</MarkdownRenderer>);

    const link = screen.getByRole<HTMLAnchorElement>('link', { name: 'Authorize Gmail' });

    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
    expect(link.hasAttribute('node')).toBe(false);
  });

  it('drops link schemes that can execute, and keeps the visible text', () => {
    render(
      <MarkdownRenderer>
        {'[Claim your run](javascript:alert(1)) and [export](data:text/html,<script/>)'}
      </MarkdownRenderer>,
    );

    for (const text of ['Claim your run', 'export']) {
      expect(screen.getByText(text).getAttribute('href')).toBe('');
    }
  });

  it('renders raw HTML in the source as text instead of markup', () => {
    render(<MarkdownRenderer>{'<img src=x onerror="alert(1)"> done'}</MarkdownRenderer>);

    expect(document.querySelector('img')).toBeNull();
    expect(document.body.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it('keeps escaped newlines inside a fenced block that already has real ones', () => {
    render(
      <TooltipProvider>
        <MarkdownRenderer>{'```js\nconst s = "a\\nb";\n```'}</MarkdownRenderer>
      </TooltipProvider>,
    );

    expect(screen.getByText('const s = "a\\nb";')).toBeTruthy();
  });

  it('does not reach for a separate window unless it was asked to', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(<MarkdownRenderer>{'[Authorize Gmail](https://connect.composio.dev/link)'}</MarkdownRenderer>);

    fireEvent.click(screen.getByRole('link', { name: 'Authorize Gmail' }), { button: 0 });

    expect(open).not.toHaveBeenCalled();
  });

  it('requests a separate browser window for external links when configured', () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(window);
    render(
      <MarkdownRenderer externalLinkTarget="window">
        {'[Authorize Gmail](https://connect.composio.dev/link)'}
      </MarkdownRenderer>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'Authorize Gmail' }));

    expect(openSpy).toHaveBeenCalledWith(
      'https://connect.composio.dev/link',
      '_blank',
      expect.stringContaining('popup=yes'),
    );
  });

  it('holds the page still once the separate window is open', () => {
    vi.spyOn(window, 'open').mockReturnValue(window);
    render(
      <MarkdownRenderer externalLinkTarget="window">
        {'[Authorize Gmail](https://connect.composio.dev/link)'}
      </MarkdownRenderer>,
    );

    expect(fireEvent.click(screen.getByRole('link', { name: 'Authorize Gmail' }))).toBe(false);
  });

  it.each([
    ['a middle click', { button: 1 }],
    ['a command-click', { button: 0, metaKey: true }],
    ['a control-click', { button: 0, ctrlKey: true }],
    ['a shift-click', { button: 0, shiftKey: true }],
    ['an alt-click', { button: 0, altKey: true }],
  ])('leaves %s to the browser', (_name, init) => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(window);
    render(
      <MarkdownRenderer externalLinkTarget="window">
        {'[Authorize Gmail](https://connect.composio.dev/link)'}
      </MarkdownRenderer>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'Authorize Gmail' }), init);

    expect(openSpy).not.toHaveBeenCalled();
  });

  it('treats a plain http link as external too', () => {
    render(<MarkdownRenderer>{'[Docs](http://example.com/docs)'}</MarkdownRenderer>);

    expect(screen.getByRole<HTMLAnchorElement>('link', { name: 'Docs' }).target).toBe('_blank');
  });

  it('reads only the start of the href when deciding whether a link leaves', () => {
    render(<MarkdownRenderer>{'[Go](/redirect?to=https://example.com)'}</MarkdownRenderer>);

    expect(screen.getByRole<HTMLAnchorElement>('link', { name: 'Go' }).target).toBe('');
  });

  it('falls back to a new tab when the browser blocks the requested window', () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    render(
      <MarkdownRenderer externalLinkTarget="window">
        {'[Authorize Gmail](https://connect.composio.dev/link)'}
      </MarkdownRenderer>,
    );

    const link = screen.getByRole<HTMLAnchorElement>('link', { name: 'Authorize Gmail' });
    const defaultAllowed = fireEvent.click(link);

    expect(openSpy).toHaveBeenCalledOnce();
    expect(defaultAllowed).toBe(true);
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
  });

  it('keeps internal links in the current tab', () => {
    render(<MarkdownRenderer>{'[Agent settings](/agents/settings)'}</MarkdownRenderer>);

    const link = screen.getByRole<HTMLAnchorElement>('link', { name: 'Agent settings' });

    expect(link.target).toBe('');
    expect(link.rel).toBe('');
  });

  it('renders a reply that is not streaming whole, with nothing left to animate', () => {
    const { container } = render(<MarkdownRenderer>{'Two words'}</MarkdownRenderer>);

    expect(container.textContent).toBe('Two words');
    expect(container.querySelectorAll('.mastra-arriving')).toHaveLength(0);
  });

  it('reveals a streamed reply a word at a time', () => {
    vi.useFakeTimers();
    const { container } = render(<Streamed text="Two **bold** words here" />);

    expect(container.textContent).toBe('');

    arrive(container, 'Two');
    expect(container.textContent).toBe('Two');

    arrive(container, 'bold');
    expect(container.textContent).toBe('Two bold');
  });

  it('never remounts a word that has landed, however far the reply runs past it', () => {
    vi.useFakeTimers();
    const reply = Array.from({ length: 60 }, (_, index) => `word${index}`).join(' ');
    const { container, rerender } = render(<Streamed text="word0" />);
    const held = (text: string) => [...container.querySelectorAll('span')].find(node => node.textContent === text);

    rerender(<Streamed text={reply} />);
    arrive(container, 'word2');
    const early = held('word1');

    arrive(container, 'word45');

    expect(early?.textContent).toBe('word1');
    expect(held('word1')).toBe(early);
  });

  it('animates only what lands after it joined a reply already far ahead', () => {
    vi.useFakeTimers();
    const word = (index: number) => `word${index}`;
    const { container } = render(<Streamed text={Array.from({ length: 310 }, (_, index) => word(index)).join(' ')} />);

    const joined = container.textContent ?? '';

    expect(joined).toBe(Array.from({ length: 10 }, (_, index) => word(index)).join(' '));
    expect(container.querySelectorAll('.mastra-arriving')).toHaveLength(0);

    arrive(container, word(11));

    const animated = [...container.querySelectorAll('.mastra-arriving')].map(node => node.textContent);

    expect(animated).toEqual([word(10), word(11)]);
  });

  it('animates the first words of a passage born under the reader\u2019s eyes, then settles them', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(
      <ArrivalScope>
        <div />
      </ArrivalScope>,
    );

    rerender(
      <ArrivalScope>
        <div />
        <MarkdownRenderer streaming>{'Let me look'}</MarkdownRenderer>
      </ArrivalScope>,
    );

    const animated = [...container.querySelectorAll('.mastra-arriving')].map(node => node.textContent);
    expect(animated).toEqual(['Let', 'me', 'look']);

    settle();

    expect(container.querySelectorAll('.mastra-arriving')).toHaveLength(0);
  });

  it('stops animating a word once its entrance is over', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<Streamed text="" />);

    rerender(<Streamed text="Two words here" />);
    arrive(container, 'here');

    expect(container.querySelectorAll('.mastra-arriving').length).toBeGreaterThan(0);

    settle();

    expect(container.querySelectorAll('.mastra-arriving')).toHaveLength(0);
  });

  it('never lands a word twice when the markdown around it is rebuilt', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<Streamed text="" />);

    rerender(<Streamed text="Two words here" />);
    arrive(container, 'here');
    settle();

    rerender(<Streamed text={'- Two words here\n'} />);
    arrive(container, 'here');

    expect(container.querySelector('li')).not.toBeNull();
    expect(container.querySelectorAll('.mastra-arriving')).toHaveLength(0);
  });

  it('fades inline code in whole rather than a letter at a time', () => {
    vi.useFakeTimers();
    const { container } = render(<Streamed text="Run `npm i` now" />);

    arrive(container, 'now');

    const code = container.querySelector('code');

    expect(code?.textContent).toBe('npm i');
    expect(code?.classList.contains('mastra-arriving')).toBe(true);
    expect(code?.querySelector('span')).toBeNull();
  });

  it('fades a code block in whole, background and all', () => {
    vi.useFakeTimers();
    const { container } = render(
      <TooltipProvider>
        <Streamed text={'```ts\nconst ok = true;\n```'} />
      </TooltipProvider>,
    );

    frames(() => !!container.querySelector('figure'));

    const block = container.querySelector('figure');

    expect(block?.classList.contains('mastra-arriving')).toBe(true);
    expect(block?.querySelector('.mastra-arriving')).toBeNull();
  });

  it('remounts no block as the reply grows past it', () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<Streamed text={'First para.\n\nSecond'} />);

    arrive(container, 'Second');
    const paragraphs = [...container.querySelectorAll('p')];

    rerender(<Streamed text={'First para.\n\nSecond para.'} />);
    arrive(container, 'para.');

    expect([...container.querySelectorAll('p')]).toEqual(paragraphs);
  });

  it('keeps every element on screen when a reply stops streaming', () => {
    vi.useFakeTimers();
    const reply = 'Intro para.\n\nSecond para.\n\n```ts\nconst ok = true;\n```\n';
    const { container, rerender } = render(
      <TooltipProvider>
        <Streamed text={reply} />
      </TooltipProvider>,
    );

    settle();
    const before = [...container.querySelectorAll('p, figure')];

    rerender(
      <TooltipProvider>
        <Streamed text={reply} streaming={false} />
      </TooltipProvider>,
    );

    expect([...container.querySelectorAll('p, figure')]).toEqual(before);
  });

  it('closes a marker the stream has not caught up with', () => {
    vi.useFakeTimers();
    const { container } = render(<Streamed text="A **bold wo" />);

    arrive(container, 'wo');

    expect(container.querySelector('strong')?.textContent).toBe('bold wo');
  });

  it('renders a half-written link as its text rather than a dead anchor', () => {
    vi.useFakeTimers();
    const { container } = render(<Streamed text="See [the docs](https://mastra" />);

    arrive(container, 'docs');

    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('the docs');
  });

  // PLTFRM-4478: bold at 550 and headings at 515 over 465 prose read as one weight in a chat reply.
  it('draws bold text and headings heavier than any text role, from a weight token', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(join(here, 'markdown-renderer.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const tokens = readFileSync(join(here, '../../../../theme/typography.css'), 'utf8');
    const weightToken = (name: string) => Number(tokens.match(new RegExp(`--${name}:\\s*(\\d+);`))?.[1]);
    const weightOf = (selector: string) => {
      const value =
        [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
          .filter(([, selectors = '']) => selectors.split(/,(?![^(]*\))/).some(entry => entry.trim() === selector))
          .map(([, , body = '']) => body.match(/font-weight:\s*([^;]+);/)?.[1]?.trim())
          .findLast(Boolean) ?? '';
      const token = value.match(/^var\(--(font-weight-[\w-]+)\)$/)?.[1];
      // A literal weight is off the token scale, so it fails every comparison below.
      return token ? weightToken(token) : Number.NaN;
    };

    const heaviestRole = weightToken('font-weight-medium');
    const bold = weightOf('.mastra-markdown strong');
    const headings = weightOf('.mastra-markdown :is(h1, h2, h3, h4, h5, h6)');

    expect(bold, 'bold').toBeGreaterThan(heaviestRole);
    expect(headings, 'headings').toBeGreaterThan(heaviestRole);
    expect(headings, 'headings against bold').toBeGreaterThanOrEqual(bold);
  });

  it('never sets a text-wrap style that re-breaks lines already on screen', () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'markdown-renderer.css'), 'utf8');

    expect(css).toContain('.mastra-markdown {');
    expect(css).not.toMatch(/text-wrap(-style)?:\s*(pretty|balance)/);
  });
});
