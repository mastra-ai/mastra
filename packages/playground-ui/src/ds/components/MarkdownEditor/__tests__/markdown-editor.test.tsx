// @vitest-environment jsdom
import { EditorSelection } from '@codemirror/state';
import type { SelectionRange } from '@codemirror/state';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { MarkdownEditor } from '../markdown-editor';
import { TooltipProvider } from '@/ds/components/Tooltip';

type OpenOptions = { editable?: boolean; files?: string[]; revealMarkupOnActiveLine?: boolean };

const open = (initial: string, { editable = true, files, revealMarkupOnActiveLine }: OpenOptions = {}) => {
  const onChange = vi.fn<(value: string) => void>();
  const editor = (reveal?: boolean) => (
    <TooltipProvider>
      <MarkdownEditor
        aria-label="Instructions"
        value={initial}
        onChange={onChange}
        editable={editable}
        files={files}
        revealMarkupOnActiveLine={reveal}
      />
    </TooltipProvider>
  );
  const { rerender } = render(editor(revealMarkupOnActiveLine));
  const textbox = screen.getByRole('textbox', { name: 'Instructions' });
  const view = EditorView.findFromDOM(textbox);
  if (!view) throw new Error('No editor view');
  return {
    textbox,
    view,
    saved: () => onChange.mock.lastCall?.[0],
    setReveal: (reveal: boolean) => rerender(editor(reveal)),
  };
};

const shownLines = (textbox: HTMLElement) => [...textbox.querySelectorAll('.cm-line')].map(line => line.textContent);

const setSelection = (view: EditorView, selection: SelectionRange) => {
  act(() => {
    view.focus();
    view.dispatch({ selection });
  });
};

const select = (view: EditorView, text: string) => {
  const from = view.state.doc.toString().indexOf(text);
  setSelection(view, EditorSelection.range(from, from + text.length));
};

const placeCaret = (view: EditorView, pos: number) => setSelection(view, EditorSelection.cursor(pos));

const firstOption = async () => {
  const [option] = await screen.findAllByRole('option');
  if (!option) throw new Error('No slash menu options');
  return option;
};

describe('MarkdownEditor — height', () => {
  it('holds three lines open by default, and fewer when asked', () => {
    render(
      <TooltipProvider>
        <MarkdownEditor variant="inline" aria-label="Body" value="" />
        <MarkdownEditor variant="inline" aria-label="Block" value="" minLines={1} />
      </TooltipProvider>,
    );

    const minHeight = (name: string) => parseFloat(getComputedStyle(screen.getByRole('textbox', { name })).minHeight);
    expect(minHeight('Block')).toBeGreaterThan(0);
    expect(minHeight('Body')).toBeCloseTo(minHeight('Block') * 3);
  });
});

describe('MarkdownEditor — what it shows', () => {
  it('reads like the rendered page while nobody is editing it', () => {
    const { textbox } = open(
      '# Review\n\nRead the **whole** diff, run `pnpm test`, see [docs](https://mastra.ai).\n- one\n> careful',
    );

    expect(shownLines(textbox)).toEqual([
      'Review',
      '',
      'Read the whole diff, run pnpm test, see docs.',
      '• one',
      'careful',
    ]);
  });

  it('draws an indented code block as a code block, its indentation hidden until the caret is on the line', () => {
    const { textbox, view } = open('Intro\n\n    const a = 1;\n    ---\n\nOutro');
    const lines = () => [...textbox.querySelectorAll('.cm-line')];

    expect(shownLines(textbox)).toEqual(['Intro', '', 'const a = 1;', '---', '', 'Outro']);
    const [, , first, second] = lines();
    expect(first?.classList).toContain('cm-md-fence-start');
    expect(second?.classList).toContain('cm-md-fence-end');
    expect(lines().filter(line => line.classList.contains('cm-md-fence-line'))).toEqual([first, second]);
    expect(textbox.querySelector('.cm-md-rule-line')).toBeNull();

    placeCaret(view, view.state.doc.line(4).to);
    expect(shownLines(textbox).slice(2, 4)).toEqual(['const a = 1;', '    ---']);
  });

  it('shows the markdown of the line holding the caret, and keeps the other lines rendered', () => {
    const { textbox, view } = open('# Review\n> careful\n- one\n- two');

    placeCaret(view, view.state.doc.line(1).to);
    expect(shownLines(textbox)).toEqual(['# Review', 'careful', '• one', '• two']);

    placeCaret(view, view.state.doc.line(3).to);
    expect(shownLines(textbox)).toEqual(['Review', 'careful', '- one', '• two']);
  });

  it('shows the markdown of every line the selection touches', () => {
    const { textbox, view } = open('# Review\n> careful\n- one\n- two');

    select(view, 'careful\n- o');

    expect(shownLines(textbox)).toEqual(['Review', '> careful', '- one', '• two']);
  });

  it('follows revealMarkupOnActiveLine when it changes while the caret stays on the line', () => {
    const { textbox, view, setReveal } = open('# Review\nBody');
    placeCaret(view, view.state.doc.line(1).to);

    setReveal(false);
    expect(shownLines(textbox)).toEqual(['Review', 'Body']);

    setReveal(true);
    expect(shownLines(textbox)).toEqual(['# Review', 'Body']);
  });

  it('keeps headings, quotes and bullets rendered while the caret is in them when the markup stays hidden', () => {
    const { textbox, view } = open('# Review\n> careful\n- one\n- two', { revealMarkupOnActiveLine: false });
    const before = shownLines(textbox);

    for (let number = 1; number <= view.state.doc.lines; number++) {
      placeCaret(view, view.state.doc.line(number).to);
      expect(shownLines(textbox)).toEqual(before);
    }
  });

  // jsdom applies no layered CSS, so the sizes and face these classes share with the renderer's h1–h3 are checked
  // in a browser; this holds each level to its class.
  it('marks each heading level with the class the renderer’s heading scale and title face apply to', () => {
    const { textbox } = open('# Review\n## Steps\n### Notes\n#### Aside');
    const marked = (className: string) => [...textbox.querySelectorAll(`.${className}`)].map(node => node.textContent);

    expect(marked('cm-md-h1')).toEqual(['Review']);
    expect(marked('cm-md-h2')).toEqual(['Steps']);
    expect(marked('cm-md-h3')).toEqual(['Notes']);
    expect(marked('cm-md-heading')).toEqual(['Review', 'Steps', 'Notes', 'Aside']);
  });

  it('shows the markup of an empty block while it is being written', () => {
    const { textbox, view } = open('- one\n- ');

    placeCaret(view, view.state.doc.length);

    expect(shownLines(textbox)).toEqual(['• one', '- ']);
  });

  it("shows bold's markdown only while the caret is inside it, so the edge of the bold is visible", () => {
    const { textbox, view } = open('Read **all** of it');

    placeCaret(view, 'Read **a'.length);
    expect(shownLines(textbox)).toEqual(['Read **all** of it']);

    placeCaret(view, 'Read **all** of i'.length);
    expect(shownLines(textbox)).toEqual(['Read all of it']);
  });

  it('opens a link whose title sits on the next line', () => {
    const { textbox } = open('See [docs](https://mastra.ai\n"Mastra docs") first');

    expect(shownLines(textbox)).toEqual(['See [docs](https://mastra.ai', '"Mastra docs") first']);
  });
});

describe('MarkdownEditor — editing around hidden block marks', () => {
  const openRendered = (initial: string) => open(initial, { revealMarkupOnActiveLine: false });

  it('types at the start of the heading text when the caret lands before its hidden marks', async () => {
    const { view, saved } = openRendered('Intro\n## Steps');
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.line(2).from);
    await user.keyboard('Next ');

    expect(saved()).toBe('Intro\n## Next Steps');
  });

  it.each([
    ['heading', '## Steps', 'Steps'],
    ['quote', '> Careful', 'Careful'],
    ['bullet', '- One', 'One'],
  ] as const)('turns a %s back into text with one Backspace at its start', async (_block, initial, expected) => {
    const { view, saved } = openRendered(`Intro\n${initial}`);
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.line(2).from);
    await user.keyboard('{Backspace}');

    expect(saved()).toBe(`Intro\n${expected}`);
  });

  it('moves left from the start of a heading to the end of the line above', async () => {
    const { view } = openRendered('Intro\n## Steps');
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.line(2).from);
    await user.keyboard('{ArrowLeft}');

    expect(view.state.selection.main.head).toBe('Intro'.length);
  });

  it.each([
    ['a heading keeps its type and opens a text line', 'Intro\n## Steps', 'Intro\n\n## Steps'],
    ['a bullet opens an empty bullet', '- one\n- two', '- one\n-\n- two'],
  ] as const)('on Enter at its start, %s above', async (_title, initial, expected) => {
    const { view, saved } = openRendered(initial);
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.line(2).from);
    await user.keyboard('{Enter}');

    expect(saved()).toBe(expected);
  });

  it('turns a heading into another block from a slash typed at its start', async () => {
    const { view, saved } = openRendered('## Steps');
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard('/h3');
    await user.click(await firstOption());

    expect(saved()).toBe('### Steps');
  });
});

describe('MarkdownEditor — editing next to shown block marks', () => {
  it('keeps a heading and opens a text line above on Enter at the start of its text', async () => {
    const { view, saved } = open('Intro\n## Steps');
    const user = userEvent.setup();

    placeCaret(view, 'Intro\n## '.length);
    await user.keyboard('{Enter}');

    expect(saved()).toBe('Intro\n\n## Steps');
  });
});

describe('MarkdownEditor — links', () => {
  const doc = 'See [docs](https://mastra.ai/docs) now';
  const card = () => document.querySelector<HTMLElement>('.cm-md-toolbar');
  const shownCard = () => {
    const shown = card();
    if (!shown) throw new Error('No link card');
    return shown;
  };

  it('keeps a link folded to its text while the caret is in it, and shows its URL in a card', async () => {
    const { textbox, view } = open(doc);

    placeCaret(view, 'See [do'.length);

    expect(shownLines(textbox)).toEqual(['See docs now']);
    await waitFor(() => expect(card()?.textContent).toBe('mastra.ai/docsEdit'));
    expect(within(shownCard()).getByRole('link', { name: 'mastra.ai/docs' }).getAttribute('href')).toBe(
      'https://mastra.ai/docs',
    );
  });

  it('does not offer a javascript: link as something to open', async () => {
    const { view } = open('Run [this](javascript:alert(1)) now');

    placeCaret(view, 'Run [th'.length);

    await waitFor(() => expect(card()?.textContent).toContain('javascript:alert(1)'));
    expect(within(shownCard()).queryByRole('link')).toBeNull();
  });

  it('opens the URL for editing from the card, then folds it again', async () => {
    const { textbox, view, saved } = open(doc);
    const user = userEvent.setup();

    placeCaret(view, 'See [do'.length);
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(shownLines(textbox)).toEqual([doc]);
    expect(document.activeElement).toBe(textbox);

    await user.keyboard('/en');
    expect(saved()).toBe('See [docs](https://mastra.ai/docs/en) now');

    placeCaret(view, 0);
    expect(shownLines(textbox)).toEqual(['See docs now']);
  });

  it.each([
    [
      'Backspace right after the link',
      'See [docs](https://mastra.ai/docs)'.length,
      '{Backspace}',
      'See [doc](https://mastra.ai/docs) now',
    ],
    ['Backspace at the start of its text', 'See ['.length, '{Backspace}', 'See[docs](https://mastra.ai/docs) now'],
    ['Delete at the end of its text', 'See [docs'.length, '{Delete}', 'See [docs](https://mastra.ai/docs)now'],
  ] as const)('edits text, never the hidden markup, on %s', async (_title, caret, keys, expected) => {
    const { view, saved } = open(doc);
    const user = userEvent.setup();

    placeCaret(view, caret);
    await user.keyboard(keys);

    expect(saved()).toBe(expected);
  });

  it('removes the link with its last character', async () => {
    const { view, saved } = open('[a](https://mastra.ai) b');
    const user = userEvent.setup();

    placeCaret(view, '[a'.length);
    await user.keyboard('{Backspace}');

    expect(saved()).toBe(' b');
  });
});

describe('MarkdownEditor — formatting', () => {
  it('bolds the selected words', async () => {
    const { view, saved } = open('Keep notes specific');
    const user = userEvent.setup();

    select(view, 'specific');
    await user.keyboard('{Control>}b{/Control}');

    expect(saved()).toBe('Keep notes **specific**');
  });

  it('strikes through the selected words', async () => {
    const { view, saved } = open('Keep notes specific');
    const user = userEvent.setup();

    select(view, 'specific');
    await user.keyboard('{Control>}{Shift>}s{/Shift}{/Control}');

    expect(saved()).toBe('Keep notes ~~specific~~');
  });

  it('takes the formatting off text that already has it', async () => {
    const { view, saved } = open('Keep notes **specific**');
    const user = userEvent.setup();

    select(view, 'specific');
    await user.keyboard('{Control>}b{/Control}');

    expect(saved()).toBe('Keep notes specific');
  });

  it('formats each selected list item without breaking the list', async () => {
    const { view, saved } = open('- one\n- two');
    const user = userEvent.setup();

    select(view, 'one\n- two');
    await user.keyboard('{Control>}i{/Control}');

    expect(saved()).toBe('- *one*\n- *two*');
  });

  it('bolds the prose around a code block and a divider without touching either', async () => {
    const { view, saved } = open('Intro\n```ts\nconst a = 1\n```\n***\nOutro');
    const user = userEvent.setup();

    select(view, view.state.doc.toString());
    await user.keyboard('{Control>}b{/Control}');

    expect(saved()).toBe('**Intro**\n```ts\nconst a = 1\n```\n***\n**Outro**');
  });

  it('bolds a word inside a table cell', async () => {
    const { view, saved } = open('| Step | Owner |\n| --- | --- |\n| Lint | Bot |');
    const user = userEvent.setup();

    select(view, 'Lint');
    await user.keyboard('{Control>}b{/Control}');

    expect(saved()).toBe('| Step | Owner |\n| --- | --- |\n| **Lint** | Bot |');
  });

  it('leaves a selection that crosses table cells alone so the cells keep their pipes', async () => {
    const { view, saved } = open('| Step | Owner |\n| --- | --- |\n| Lint | Bot |');
    const user = userEvent.setup();

    select(view, 'Lint | Bot');
    await user.keyboard('{Control>}b{/Control}');

    expect(saved()).toBeUndefined();
  });

  it('leaves whole table rows alone so the cells keep their pipes', async () => {
    const { view, saved } = open('| Step | Owner |\n| --- | --- |\n| Lint | Bot |');
    const user = userEvent.setup();

    select(view, view.state.doc.toString());
    await user.keyboard('{Control>}b{/Control}');

    expect(saved()).toBeUndefined();
  });

  it.each([
    [
      'types bold text from a shortcut at the caret, and the same shortcut ends it',
      '{Control>}b{/Control}loud{Control>}b{/Control} quiet',
      'Say **loud** quiet',
    ],
    [
      'types bold italic text from both shortcuts at the caret',
      '{Control>}b{/Control}{Control>}i{/Control}loud',
      'Say ***loud***',
    ],
  ] as const)('%s', async (_title, input, expected) => {
    const { view, saved } = open('Say ');
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.length);
    await user.keyboard(input);

    expect(saved()).toBe(expected);
  });

  it('leaves code alone when a shortcut is pressed inside a code block', async () => {
    const { view, saved } = open('```\nconst a = 1\n```');
    const user = userEvent.setup();

    placeCaret(view, '```\nconst'.length);
    await user.keyboard('{Control>}b{/Control}{Control>}k{/Control}');

    expect(saved()).toBeUndefined();
    expect(view.state.doc.toString()).toBe('```\nconst a = 1\n```');
  });

  it('offers formatting for selected text and marks what the selection already has', async () => {
    const { textbox, view, saved } = open('Keep notes **specific**');
    const user = userEvent.setup();

    expect(screen.queryByRole('toolbar', { name: 'Formatting' })).toBeNull();

    select(view, 'specific');
    const toolbar = await screen.findByRole('toolbar', { name: 'Formatting' });
    const pressed = (name: string) => within(toolbar).getByRole('button', { name }).getAttribute('aria-pressed');
    expect(pressed('Bold')).toBe('true');
    expect(pressed('Italic')).toBe('false');

    await user.click(within(toolbar).getByRole('button', { name: 'Italic' }));

    expect(saved()).toBe('Keep notes ***specific***');
    expect(document.activeElement).toBe(textbox);
    expect(pressed('Italic')).toBe('true');
  });

  it('puts the formatting away once the selection collapses', async () => {
    const { view } = open('Keep notes specific');

    select(view, 'specific');
    await screen.findByRole('toolbar', { name: 'Formatting' });

    placeCaret(view, 0);
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Formatting' })).toBeNull());
  });

  it('links the selected words to a pasted URL', async () => {
    const { view, saved } = open('See the docs first');
    const user = userEvent.setup();

    select(view, 'docs');
    await user.paste('https://mastra.ai/docs');

    expect(saved()).toBe('See the [docs](https://mastra.ai/docs) first');
  });

  it('leaves read-only text alone when a URL is pasted over it', () => {
    const { view, saved } = open('See the docs first', { editable: false });

    select(view, 'docs');
    fireEvent.paste(view.contentDOM, { clipboardData: { getData: () => 'https://mastra.ai/docs' } });

    expect(saved()).toBeUndefined();
    expect(view.state.doc.toString()).toBe('See the docs first');
  });

  it('links the selected words to a URL typed after the shortcut', async () => {
    const { view, saved } = open('See the docs first');
    const user = userEvent.setup();

    select(view, 'docs');
    await user.keyboard('{Control>}k{/Control}https://mastra.ai/docs');

    expect(saved()).toBe('See the [docs](https://mastra.ai/docs) first');
  });
});

describe('MarkdownEditor — turn into', () => {
  it('turns every selected line into a numbered list from the toolbar, keeping the editor focused', async () => {
    const { textbox, view, saved } = open('Plan\n- one\n- two');
    const user = userEvent.setup();

    select(view, 'one\n- two');
    const formatting = await screen.findByRole('toolbar', { name: 'Formatting' });
    await user.click(within(formatting).getByRole('button', { name: 'Bulleted list' }));

    const turnInto = screen.getByRole('toolbar', { name: 'Turn into' });
    expect(within(turnInto).getByRole('button', { name: 'Bulleted list' }).getAttribute('aria-pressed')).toBe('true');
    await user.click(within(turnInto).getByRole('button', { name: 'Numbered list' }));

    expect(saved()).toBe('Plan\n1. one\n2. two');
    expect(document.activeElement).toBe(textbox);
    expect(screen.queryByRole('toolbar', { name: 'Turn into' })).toBeNull();
  });

  it('closes the list when another selection is made', async () => {
    const { view } = open('First line\nSecond line');
    const user = userEvent.setup();

    select(view, 'First');
    await user.click(await screen.findByRole('button', { name: 'Text' }));
    expect(screen.getByRole('toolbar', { name: 'Turn into' })).not.toBeNull();

    select(view, 'Second');

    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Turn into' })).toBeNull());
    expect(screen.getByRole('toolbar', { name: 'Formatting' })).not.toBeNull();
  });

  it('turns a heading back into text and undoes it in one step', async () => {
    const { view, saved } = open('## Steps');
    const user = userEvent.setup();

    select(view, 'Steps');
    await user.click(await screen.findByRole('button', { name: 'Heading 2' }));
    await user.click(screen.getByRole('button', { name: 'Text' }));
    expect(saved()).toBe('Steps');

    await user.keyboard('{Control>}z{/Control}');
    expect(saved()).toBe('## Steps');
  });

  it('leaves code, tables, dividers and underlined headings alone when they are part of the selection', async () => {
    const fixed = [
      '```\nconst a = 1\n```',
      '    indented = code',
      '| A | B |\n| --- | --- |',
      '* * *',
      'Title\n=====',
    ].join('\n\n');
    const { view, saved } = open(`Intro\n\n${fixed}\n\nOutro`);
    const user = userEvent.setup();

    select(view, view.state.doc.toString());
    await user.click(await screen.findByRole('button', { name: 'Text' }));
    await user.click(screen.getByRole('button', { name: 'Quote' }));

    expect(saved()).toBe(`> Intro\n\n${fixed}\n\n> Outro`);
  });
});

describe('MarkdownEditor — slash menu', () => {
  it('turns a line into the block picked after a slash', async () => {
    const { view, saved } = open('');
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard('/bul');
    await user.click(await screen.findByRole('option', { name: /Bulleted list/ }));
    await user.keyboard('First step');

    expect(saved()).toBe('- First step');
  });

  it('adds a divider under a paragraph without turning the paragraph into a heading', async () => {
    const { view, saved } = open('Intro\n');
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.length);
    await user.keyboard('/div');
    await user.click(await screen.findByRole('option', { name: /Divider/ }));

    expect(saved()).toBe('Intro\n***\n');
  });

  it('keeps a slash typed inside a sentence as plain text', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => vi.useRealTimers());
    const { view, saved } = open('either');
    const user = userEvent.setup({
      advanceTimers: ms => {
        vi.advanceTimersByTime(ms);
      },
    });

    placeCaret(view, view.state.doc.length);
    await user.keyboard('/h');
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.queryByRole('listbox')).toBeNull();
    expect(saved()).toBe('either/h');
  });
  it('lists every block for a bare slash, starting with Text, so Enter alone only drops the slash', async () => {
    const { view, saved } = open('');
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard('/');
    const options = await screen.findAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual([
      'Text',
      'Heading 1#',
      'Heading 2##',
      'Heading 3###',
      'Bulleted list-',
      'Numbered list1.',
      'Task list- [ ]',
      'Quote>',
      'Code block```',
      'Table|',
      'Divider***',
    ]);
    expect(options.every(option => option.querySelector('svg[aria-hidden="true"]'))).toBe(true);
    // The menu ignores Enter for its first 75ms, so a fast typist can't pick by accident.
    await act(() => new Promise(resolve => setTimeout(resolve, 100)));
    await user.keyboard('{Enter}');

    expect(saved()).toBe('');
  });

  it.each([
    ['/todo', 'Task list', '- [ ] '],
    ['/#', 'Heading 1', '# '],
    ['/ol', 'Numbered list', '1. '],
    ['/hr', 'Divider', '***\n'],
    ['/table', 'Table', '| Column | Column |\n| --- | --- |\n|  |  |'],
  ] as const)('finds a block by its shorthand: %s picks %s', async (typed, name, expected) => {
    const { view, saved } = open('');
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard(typed);
    const first = await firstOption();
    expect(first.textContent?.startsWith(name)).toBe(true);
    await user.click(first);

    expect(saved()).toBe(expected);
  });

  it('turns an existing list item into the picked heading, dropping its marker', async () => {
    const { view, saved } = open('- First step');
    const user = userEvent.setup();

    placeCaret(view, '- '.length);
    await user.keyboard('/h2');
    const option = await firstOption();
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(option.textContent).toBe('Heading 2##');
    await user.click(option);

    expect(saved()).toBe('## First step');
  });

  it('offers only line blocks on a line that already has text, so a code block never splits it', async () => {
    const { view } = open('First step');
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard('/');
    const options = await screen.findAllByRole('option');

    expect(options.map(option => option.textContent)).not.toContain('Code block```');
  });

  it('takes the highlighted block on Tab instead of indenting the line', async () => {
    const { view, saved } = open('');
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard('/bul');
    await screen.findByRole('listbox');
    await act(() => new Promise(resolve => setTimeout(resolve, 100)));
    await user.keyboard('{Tab}');

    expect(saved()).toBe('- ');
  });

  it('stays closed after Escape so a path that starts with a slash can be typed', async () => {
    const { view, saved } = open('');
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard('/');
    await screen.findByRole('listbox');
    await user.keyboard('{Escape}h');
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    expect(screen.queryByRole('listbox')).toBeNull();

    await user.keyboard('ome');
    expect(saved()).toBe('/home');
  });
});

describe('MarkdownEditor — slash menu popover', () => {
  it('draws the menu in a popover that leaves the caret typing in the editor', async () => {
    const { view, saved } = open('');
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard('/');
    const listbox = await screen.findByRole('listbox');

    expect(listbox.closest('[data-slot="popover-content"]')).not.toBeNull();
    expect(document.activeElement).toBe(view.contentDOM);
    await act(() => new Promise(resolve => setTimeout(resolve, 100)));
    await user.keyboard('{ArrowDown}{Enter}');

    expect(saved()).toBe('# ');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(view.contentDOM);
  });

  it.each([
    ['below the slash when there is room', 40, 'bottom'],
    ['above the slash near the bottom of the window', 740, 'top'],
  ])('opens %s', async (_where, top, side) => {
    // jsdom has no layout: a 1024×768 window, a 200px menu, and the slash wherever the case puts it.
    const width = vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1024);
    const height = vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(768);
    const size = (axis: 'offsetWidth' | 'offsetHeight') =>
      vi.spyOn(HTMLElement.prototype, axis, 'get').mockImplementation(function (this: HTMLElement) {
        return this.hasAttribute('data-side') ? 200 : 0;
      });
    const menuWidth = size('offsetWidth');
    const menuHeight = size('offsetHeight');
    onTestFinished(() => [width, height, menuWidth, menuHeight].forEach(spy => spy.mockRestore()));
    const { view } = open('');
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 40, right: 40, top, bottom: top + 20 });
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard('/');
    const listbox = await screen.findByRole('listbox');

    await waitFor(() => expect(listbox.closest('[data-side]')?.getAttribute('data-side')).toBe(side));
  });
});

describe('MarkdownEditor — Tab', () => {
  it('nests a list item under the one above, and Shift-Tab brings it back out', async () => {
    const { view, saved } = open('1. one\n2. two\n   - child');
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.line(2).to);
    await user.keyboard('{Tab}');
    expect(saved()).toBe('1. one\n   2. two\n      - child');

    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(saved()).toBe('1. one\n2. two\n   - child');
  });

  it('indents fenced code at the caret, and Shift-Tab takes it back', async () => {
    const { view, saved } = open('```\nreturn a;\n```');
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.line(2).from);
    await user.keyboard('{Tab}{Tab}');
    expect(saved()).toBe('```\n    return a;\n```');

    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(saved()).toBe('```\n  return a;\n```');
  });

  it.each([
    ['a paragraph', 'Some text'],
    ['a heading', '# Title'],
    ['a quote', '> Quoted'],
    ['a list item with nothing above to nest under', '- only'],
    ['a code fence line', '```\nreturn a;\n```'],
  ])('moves focus on from %s without indenting it', async (_where, initial) => {
    const { view, saved } = open(initial);
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.line(1).to);
    await user.keyboard('{Tab}');

    expect(saved()).toBeUndefined();
    expect(view.state.doc.toString()).toBe(initial);
    expect(view.hasFocus).toBe(false);
  });

  it.each([
    ['from prose into a code fence', 'Intro', 'return'],
    ['from a code fence into prose', 'return', 'Outro'],
  ])('leaves a selection reaching %s alone', async (_where, start, end) => {
    const initial = 'Intro\n```\nreturn a;\n```\nOutro';
    const { view, saved } = open(initial);
    const user = userEvent.setup();

    setSelection(view, EditorSelection.range(initial.indexOf(start), initial.indexOf(end) + end.length));
    await user.keyboard('{Tab}');

    expect(saved()).toBeUndefined();
    expect(view.hasFocus).toBe(false);
  });

  it.each([
    ['a list-like line in an indented code block', 'Intro\n\n    - a\n    - b', '    - b', '    - b'],
    ['a selection from a list item into a fence', '- a\n- b\n```\n- c\n```', '- b', '- c'],
    ['a list-like line in a raw HTML block', 'Intro\n\n<div>\n- a\n- b\n</div>', '- b', '- b'],
    ['an item whose only earlier item is raw HTML', '<div>\n- literal\n\n- real', '- real', '- real'],
  ])('leaves %s alone', async (_where, initial, start, end) => {
    const { view, saved } = open(initial);
    const user = userEvent.setup();

    setSelection(view, EditorSelection.range(initial.indexOf(start), initial.lastIndexOf(end) + end.length));
    await user.keyboard('{Tab}');

    expect(saved()).toBeUndefined();
    expect(view.hasFocus).toBe(false);
  });

  it('never indents a read-only document', () => {
    const initial = '- one\n- two\n```\nreturn a;\n```';
    const { view } = open(initial, { editable: false });
    const press = (pos: number, shiftKey = false) => {
      act(() => view.dispatch({ selection: EditorSelection.cursor(pos) }));
      return runScopeHandlers(view, new KeyboardEvent('keydown', { key: 'Tab', shiftKey }), 'editor');
    };

    expect(press(view.state.doc.line(2).to)).toBe(false);
    expect(press(view.state.doc.line(4).from)).toBe(false);
    expect(press(view.state.doc.line(4).from, true)).toBe(false);
    expect(view.state.doc.toString()).toBe(initial);
  });
});

describe('MarkdownEditor — slash menu, scrolled', () => {
  // jsdom has no layout: lay the rows out 30px apart in a popup that shows the first five.
  const rowHeight = 30;
  const viewportHeight = 150;
  const scrollerOf = (list: Element) => {
    for (let node = list.parentElement; node; node = node.parentElement) {
      if (node.style.overflowY === 'scroll') return node;
    }
    return null;
  };
  const layOutRows = () => {
    const layout = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const list = this.closest('[role="listbox"]');
      if (list && this.getAttribute('role') === 'option') {
        const index = [...list.children].indexOf(this);
        return new DOMRect(0, index * rowHeight - (scrollerOf(list)?.scrollTop ?? 0), 200, rowHeight);
      }
      const listInside = this.querySelector('[role="listbox"]');
      if (listInside && (scrollerOf(listInside) === this || this.classList.contains('cm-tooltip-autocomplete'))) {
        return new DOMRect(0, 0, 200, viewportHeight);
      }
      return new DOMRect();
    });
    onTestFinished(() => layout.mockRestore());
  };

  it('scrolls the highlighted block into view as the arrows move past the rows that fit', async () => {
    layOutRows();
    const { view } = open('');
    const user = userEvent.setup();
    const highlighted = () => {
      const option = document.querySelector('[role="option"][aria-selected]');
      if (!option) throw new Error('No highlighted block');
      return { name: option.textContent, box: option.getBoundingClientRect() };
    };

    placeCaret(view, 0);
    await user.keyboard('/');
    const list = await screen.findByRole('listbox');
    await waitFor(() => expect(scrollerOf(list)).not.toBeNull());
    // CodeMirror ignores keys for a moment after the menu opens.
    await act(() => new Promise(resolve => setTimeout(resolve, 100)));

    await user.keyboard('{ArrowDown>7/}');
    await waitFor(() => expect(highlighted().box.bottom).toBeLessThanOrEqual(viewportHeight));
    expect(highlighted().name).toMatch(/Quote/);
    expect(highlighted().box.top).toBeGreaterThanOrEqual(0);

    await user.keyboard('{ArrowUp>7/}');
    await waitFor(() => expect(highlighted().box.top).toBeGreaterThanOrEqual(0));
    expect(highlighted().name).toMatch(/^Text/);
  });

  it("hides a variable's description once its row scrolls out of the menu", async () => {
    layOutRows();
    const properties = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`var${index}`, { type: 'string', description: `About var${index}` }]),
    );
    render(
      <TooltipProvider>
        <MarkdownEditor aria-label="Prompt" value="" variables={{ type: 'object', properties }} />
      </TooltipProvider>,
    );
    const view = EditorView.findFromDOM(screen.getByRole('textbox', { name: 'Prompt' }));
    if (!view) throw new Error('No editor view');
    const user = userEvent.setup();
    const description = () => document.querySelector<HTMLElement>('.cm-completionInfo');
    // CodeMirror gives a placed description a max width, and parks a hidden one off-screen without one.
    const shown = () => Boolean(description()?.style.maxWidth);
    // jsdom's page has no size, so CodeMirror would find no room to place the description in.
    const width = vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1024);
    const height = vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(768);
    onTestFinished(() => {
      width.mockRestore();
      height.mockRestore();
    });

    placeCaret(view, 0);
    await user.keyboard('{{{{var');
    const list = await screen.findByRole('listbox');
    await waitFor(() => expect(scrollerOf(list)).not.toBeNull());
    await waitFor(() => expect(description()?.textContent).toBe('About var0'));
    await waitFor(() => expect(shown()).toBe(true));

    const scroller = scrollerOf(list);
    if (!scroller) throw new Error('No scroller');
    scroller.scrollTop = 3 * rowHeight;
    fireEvent.scroll(scroller);

    await waitFor(() => expect(shown()).toBe(false));
  });
});

describe('MarkdownEditor — slash cue', () => {
  const cues = () => [...document.querySelectorAll('.cm-md-slash-cue')];

  it('points to the slash menu on the empty line being written, and opens it when clicked', async () => {
    const { view, saved } = open('Intro\n\nOutro\n');
    const user = userEvent.setup();

    expect(cues()).toHaveLength(0);
    placeCaret(view, view.state.doc.line(2).from);
    // The first cue of a run fills in a microtask later, once its template has rendered.
    await waitFor(() => expect(cues().map(cue => cue.textContent)).toEqual(['Type / for blocks']));

    const cue = screen.getByRole('button', { name: 'Type / for blocks' });
    expect(cue.querySelector('kbd')?.textContent).toBe('/');
    await user.click(cue);

    expect(await screen.findByRole('listbox')).not.toBeNull();
    expect(saved()).toBe('Intro\n/\nOutro\n');
    placeCaret(view, 0);
    expect(cues()).toHaveLength(0);
  });

  it('opens the menu when the cue is activated without a pointer, as assistive technology does', async () => {
    const { view } = open('Intro\n\nOutro\n');

    placeCaret(view, view.state.doc.line(2).from);
    fireEvent.click(screen.getByRole('button', { name: 'Type / for blocks' }));

    expect(await screen.findByRole('listbox')).not.toBeNull();
  });

  it.each([
    ['inside a code block', '```\n\n```', 2, true],
    ['in read-only text', 'Intro\n\n', 2, false],
  ] as const)('is not shown on an empty line %s', (_where, initial, line, editable) => {
    const { view } = open(initial, { editable });

    placeCaret(view, view.state.doc.line(line).from);

    expect(cues()).toHaveLength(0);
  });
});

describe('MarkdownEditor — file references', () => {
  const files = ['SKILL.md', 'examples/table.md', 'examples/chart.md', 'scripts/build-table.ts'];
  const optionLabels = async () => (await screen.findAllByRole('option')).map(option => option.textContent);

  it('suggests the files that fuzzily match what follows @, best match first, and inserts the pick as inline code', async () => {
    const { view, saved } = open('Format results like ', { files });
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.length);
    await user.keyboard('@extbl');
    expect(await optionLabels()).toEqual(['examples/table.md']);

    await user.click(await firstOption());

    expect(saved()).toBe('Format results like `examples/table.md`');
  });

  it('lists every file for a bare @', async () => {
    const { view } = open('See ', { files });
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.length);
    await user.keyboard('@');

    expect(await optionLabels()).toHaveLength(files.length);
  });

  it.each([
    ['in an email address', 'Mail team', '@ex'],
    ['inside inline code', 'Run `npm i ', '@ex'],
  ] as const)('stays closed for @ %s', async (_where, initial, typed) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => vi.useRealTimers());
    const { view } = open(initial, { files });
    const user = userEvent.setup({
      advanceTimers: ms => {
        vi.advanceTimersByTime(ms);
      },
    });

    placeCaret(view, view.state.doc.length);
    await user.keyboard(typed);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('wraps a path that holds a backtick in a longer fence, so the inline code stays whole', async () => {
    const { view, saved } = open('', { files: ['notes/`draft`.md'] });
    const user = userEvent.setup();

    placeCaret(view, 0);
    await user.keyboard('@dra');
    await user.click(await firstOption());

    expect(saved()).toBe('`` notes/`draft`.md ``');
  });
});

describe('MarkdownEditor — variables', () => {
  it('suggests the variables after {{ and fills one in', async () => {
    const onChange = vi.fn<(value: string) => void>();
    render(
      <TooltipProvider>
        <MarkdownEditor
          aria-label="Prompt"
          value="Hi "
          onChange={onChange}
          variables={{ type: 'object', properties: { customerName: { type: 'string' } } }}
        />
      </TooltipProvider>,
    );
    const view = EditorView.findFromDOM(screen.getByRole('textbox', { name: 'Prompt' }));
    if (!view) throw new Error('No editor view');
    const user = userEvent.setup();

    placeCaret(view, view.state.doc.length);
    await user.keyboard('{{{{cus');
    await user.click(await screen.findByRole('option', { name: /customerName/ }));

    expect(onChange.mock.lastCall?.[0]).toContain('Hi {{customerName');
  });
});
