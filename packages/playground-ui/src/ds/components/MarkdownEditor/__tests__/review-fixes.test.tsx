// @vitest-environment jsdom
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MarkdownEditor } from '../markdown-editor';
import { TooltipProvider } from '@/ds/components/Tooltip';

const open = (initial: string, { revealMarkupOnActiveLine }: { revealMarkupOnActiveLine?: boolean } = {}) => {
  const onChange = vi.fn<(value: string) => void>();
  render(
    <TooltipProvider>
      <MarkdownEditor
        aria-label="Instructions"
        value={initial}
        onChange={onChange}
        revealMarkupOnActiveLine={revealMarkupOnActiveLine}
      />
    </TooltipProvider>,
  );
  const view = EditorView.findFromDOM(screen.getByRole('textbox', { name: 'Instructions' }));
  if (!view) throw new Error('No editor view');
  return { view, saved: () => onChange.mock.lastCall?.[0] };
};

const placeCaret = (view: EditorView, pos: number) =>
  act(() => {
    view.focus();
    view.dispatch({ selection: EditorSelection.cursor(pos) });
  });

const select = (view: EditorView, text: string) =>
  act(() => {
    const from = view.state.doc.toString().indexOf(text);
    view.focus();
    view.dispatch({ selection: EditorSelection.range(from, from + text.length) });
  });

async function turnInto(view: EditorView, text: string, target: string) {
  const user = userEvent.setup();
  select(view, text);
  const formatting = await screen.findByRole('toolbar', { name: 'Formatting' });
  const [trigger] = within(formatting).getAllByRole('button');
  if (!trigger) throw new Error('No Turn into button');
  await user.click(trigger);
  await user.click(within(screen.getByRole('toolbar', { name: 'Turn into' })).getByRole('button', { name: target }));
}

describe('MarkdownEditor — keeping the line when the caret goes to its start behind hidden marks', () => {
  const openRendered = (initial: string) => open(initial, { revealMarkupOnActiveLine: false });

  it.each([
    ['heading', 'Intro\n## Steps', 'Intro\n## Now Steps'],
    ['bullet', 'Intro\n- Steps', 'Intro\n- Now Steps'],
  ] as const)('types at the start of a %s after Home', async (_block, initial, expected) => {
    const { view, saved } = openRendered(initial);
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.length);
    await user.keyboard('{Home}Now ');

    expect(saved()).toBe(expected);
  });

  it('selects to the start of the heading text with Shift+Home, and typing replaces only that', async () => {
    const { view, saved } = openRendered('Intro\n## Steps');
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.length);
    await user.keyboard('{Shift>}{Home}{/Shift}Plan');

    expect(saved()).toBe('Intro\n## Plan');
  });
});

describe('MarkdownEditor — closing heading marks', () => {
  it('shows the closing # while the caret is on the heading, so typing at the end lands in view', () => {
    const { view } = open('# Title #', { revealMarkupOnActiveLine: false });
    const shown = () => [...document.querySelectorAll('.cm-line')].map(line => line.textContent);

    expect(shown()).toEqual(['Title']);
    placeCaret(view, view.state.doc.length);

    expect(shown()).toEqual(['Title #']);
  });
});

describe('MarkdownEditor — Turn into keeps text that only looks like markup', () => {
  it('keeps a number at the start of a heading', async () => {
    const { view, saved } = open('# 1. Install');

    await turnInto(view, '1. Install', 'Heading 2');

    expect(saved()).toBe('## 1. Install');
  });

  it('bolds a whole heading whose text starts with a number', async () => {
    const { view, saved } = open('# 1. Install');
    const user = userEvent.setup();

    select(view, '1. Install');
    await user.keyboard('{Control>}b{/Control}');

    expect(saved()).toBe('# **1. Install**');
  });

  it('drops the closing hashes of a heading that becomes text', async () => {
    const { view, saved } = open('# Title #');

    await turnInto(view, 'Title', 'Text');

    expect(saved()).toBe('Title');
  });

  it('leaves a code block inside a quote alone', async () => {
    const fence = '> ```\n> code\n> ```';
    const { view, saved } = open(`> Intro\n${fence}`);

    await turnInto(view, view.state.doc.toString(), 'Text');

    expect(saved()).toBe(`Intro\n${fence}`);
  });
});

describe('MarkdownEditor — deleting next to folded links', () => {
  it.each([
    ['Backspace before the second of two links', '[ab](u)['.length, '{Backspace}', '[a](u)[cd](v)'],
    ['Delete after the first of two links', '[ab'.length, '{Delete}', '[ab](u)[d](v)'],
  ] as const)('deletes visible text, not hidden markup, on %s', async (_title, caret, keys, expected) => {
    const { view, saved } = open('[ab](u)[cd](v)');
    const user = userEvent.setup();

    placeCaret(view, caret);
    await user.keyboard(keys);

    expect(saved()).toBe(expected);
  });

  it('removes a whole emoji, and with it the link, on Backspace after it', async () => {
    const { view, saved } = open('Go [😀](https://mastra.ai) now');
    const user = userEvent.setup();

    placeCaret(view, 'Go [😀](https://mastra.ai)'.length);
    await user.keyboard('{Backspace}');

    expect(saved()).toBe('Go  now');
  });

  it('opens a link written in angle brackets from its card', async () => {
    const { view } = open('See [docs](<https://mastra.ai/docs>) now');

    placeCaret(view, 'See [do'.length);

    const link = await screen.findByRole('link', { name: 'mastra.ai/docs' });
    expect(link.getAttribute('href')).toBe('https://mastra.ai/docs');
  });
});

describe('MarkdownEditor — the slash cue after a controlled value change', () => {
  it('shows its text when the first cue appears because the value was cleared', async () => {
    vi.resetModules();
    const { MarkdownEditor: FreshEditor } = await import('../markdown-editor');
    let clear = () => {};
    function Controlled() {
      const [value, setValue] = useState('Draft');
      clear = () => setValue('');
      return <FreshEditor aria-label="Fresh" value={value} onChange={setValue} />;
    }
    render(
      <TooltipProvider>
        <Controlled />
      </TooltipProvider>,
    );
    const view = EditorView.findFromDOM(screen.getByRole('textbox', { name: 'Fresh' }));
    if (!view) throw new Error('No editor view');
    placeCaret(view, view.state.doc.length);

    act(() => clear());
    await act(() => Promise.resolve());

    const cue = document.querySelector('.cm-md-slash-cue');
    expect(cue?.textContent).toBe('Type / for blocks');
  });
});
