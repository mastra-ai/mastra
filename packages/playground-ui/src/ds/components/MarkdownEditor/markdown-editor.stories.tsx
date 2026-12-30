import { EditorView } from '@codemirror/view';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { TooltipProvider } from '../Tooltip';
import { MarkdownEditor } from './markdown-editor';
import type { MarkdownEditorProps } from './markdown-editor';

const instructions = `# Review a pull request

Read the **whole diff** before commenting, and keep each note *specific*.

## Steps

- Run \`pnpm test\` for the touched package
- Check the [contributing guide](https://mastra.ai/docs) for naming
- Flag missing changesets

> Ask for context when the intent is unclear.

---

\`\`\`ts
const verdict = approve ? 'approve' : 'request changes';
\`\`\`
`;

function ControlledMarkdownEditor(props: MarkdownEditorProps) {
  const [value, setValue] = useState(props.value);
  return <MarkdownEditor {...props} value={value} onChange={setValue} />;
}

const meta: Meta<typeof MarkdownEditor> = {
  title: 'Design System/Composite/MarkdownEditor',
  component: MarkdownEditor,
  render: args => <ControlledMarkdownEditor {...args} />,
  decorators: [
    Story => (
      <TooltipProvider>
        <Story />
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'padded',
  },
  argTypes: {
    variant: {
      control: { type: 'select' },
      options: ['default', 'inline'],
    },
    editable: {
      control: { type: 'boolean' },
    },
    revealMarkupOnActiveLine: {
      control: { type: 'boolean' },
    },
  },
};

export default meta;
type Story = StoryObj<typeof MarkdownEditor>;

export const Default: Story = {
  args: {
    value: instructions,
    'aria-label': 'Instructions',
    className: 'max-w-[560px]',
  },
};

export const Inline: Story = {
  args: {
    ...Default.args,
    variant: 'inline',
  },
};

export const Empty: Story = {
  args: {
    value: '',
    placeholder: 'Write the instructions agents follow',
    'aria-label': 'Instructions',
    className: 'max-w-[560px]',
  },
  parameters: {
    docs: {
      description: {
        story: 'Type `/` at the start of a line for block types, or select text for formatting and Turn into.',
      },
    },
  },
};

// Zero-delay typing outruns the controlled value round trip and drops keys; a person never types that fast.
const user = userEvent.setup({ delay: 40 });

function editorIn(canvasElement: HTMLElement) {
  const view = EditorView.findFromDOM(within(canvasElement).getByRole('textbox', { name: 'Instructions' }));
  if (!view) throw new Error('No editor view');
  return view;
}

function putCaretOnEmptyLine(canvasElement: HTMLElement) {
  const view = editorIn(canvasElement);
  view.focus();
  view.dispatch({ selection: { anchor: view.state.doc.line(2).from } });
}

function selectWords(canvasElement: HTMLElement, words: string) {
  const view = editorIn(canvasElement);
  const from = view.state.doc.toString().indexOf(words);
  view.focus();
  view.dispatch({ selection: { anchor: from, head: from + words.length } });
}

export const EmptyLineCue: Story = {
  args: Default.args,
  play: async ({ canvasElement }) => {
    putCaretOnEmptyLine(canvasElement);
    await waitFor(() => expect(canvasElement.querySelector('.cm-md-slash-cue')).toHaveTextContent('Type / for blocks'));
  },
};

export const SlashMenu: Story = {
  args: Default.args,
  parameters: {
    docs: {
      description: {
        story: 'The arrow keys move the highlight; Enter or Tab picks the highlighted block.',
      },
    },
  },
  play: async ({ canvasElement }) => {
    putCaretOnEmptyLine(canvasElement);
    await user.keyboard('/');
    const menu = within(document.body);
    await expect(await menu.findByRole('listbox')).toBeVisible();
    // The menu ignores keys for its first 75ms, so a fast typist can't pick by accident.
    await new Promise(resolve => setTimeout(resolve, 100));
    await user.keyboard('{ArrowDown}{ArrowDown}');
    await waitFor(() =>
      expect(menu.getByRole('option', { name: /Heading 2/ })).toHaveAttribute('aria-selected', 'true'),
    );
  },
};

function putCaretAfter(canvasElement: HTMLElement, text: string) {
  const view = editorIn(canvasElement);
  view.focus();
  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf(text) + text.length } });
}

const showsLine = (canvasElement: HTMLElement, text: string) =>
  [...canvasElement.querySelectorAll('.cm-line')].some(line => line.textContent === text);

export const MarkupOnActiveLine: Story = {
  args: Default.args,
  parameters: {
    docs: {
      description: {
        story:
          'The line being edited shows its markdown, here `## ` before the heading; the other lines stay rendered.',
      },
    },
  },
  play: async ({ canvasElement }) => {
    putCaretAfter(canvasElement, '## Steps');
    await waitFor(() => expect(showsLine(canvasElement, '## Steps')).toBe(true));
  },
};

export const MarkupHiddenOnActiveLine: Story = {
  args: {
    ...Default.args,
    revealMarkupOnActiveLine: false,
  },
  parameters: {
    docs: {
      description: {
        story: 'With `revealMarkupOnActiveLine` off, the line being edited stays rendered like the others.',
      },
    },
  },
  play: async ({ canvasElement }) => {
    putCaretAfter(canvasElement, '## Steps');
    await waitFor(() => expect(showsLine(canvasElement, 'Steps')).toBe(true));
  },
};

export const SlashSearch: Story = {
  args: Default.args,
  play: async ({ canvasElement }) => {
    putCaretOnEmptyLine(canvasElement);
    await user.keyboard('/list');
    await expect(await within(document.body).findByRole('option', { name: /Task list/ })).toBeVisible();
  },
};

export const SelectionToolbar: Story = {
  args: Default.args,
  play: async ({ canvasElement }) => {
    selectWords(canvasElement, 'whole diff');
    await expect(await within(document.body).findByRole('toolbar', { name: 'Formatting' })).toBeVisible();
  },
};

export const TurnInto: Story = {
  args: Default.args,
  play: async ({ canvasElement }) => {
    selectWords(canvasElement, 'Run `pnpm test`');
    const body = within(document.body);
    await user.click(await body.findByRole('button', { name: 'Bulleted list' }));
    await expect(body.getByRole('toolbar', { name: 'Turn into' })).toBeVisible();
  },
};

export const LinkCard: Story = {
  args: Default.args,
  play: async ({ canvasElement }) => {
    const view = editorIn(canvasElement);
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf('contributing') + 4 } });
    await expect(await within(document.body).findByRole('button', { name: 'Edit' })).toBeVisible();
  },
};

export const FileReferences: Story = {
  args: {
    ...Default.args,
    files: ['SKILL.md', 'examples/table.md', 'examples/chart.md', 'scripts/build-table.ts'],
  },
  parameters: {
    docs: {
      description: {
        story: 'Type `@` to point at one of `files`. Matching is fuzzy, so `@extbl` finds `examples/table.md`.',
      },
    },
  },
  play: async ({ canvasElement }) => {
    putCaretOnEmptyLine(canvasElement);
    await user.keyboard('@extbl');
    await expect(await within(document.body).findByRole('option', { name: /examples\/table\.md/ })).toBeVisible();
  },
};

export const ReadOnly: Story = {
  args: {
    ...Default.args,
    editable: false,
  },
};
