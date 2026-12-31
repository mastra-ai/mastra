import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, within } from 'storybook/test';
import { CommandComposer } from '../../../../../.storybook/fixtures/command-composer';

const meta = {
  title: 'AI/Composer/Commands',
  component: CommandComposer,
  parameters: {
    docs: {
      description: {
        component:
          'Compose ComposerSuggestions with useComposerCommands. Attach inputRef to ComposerInput, spread inputProps onto it, and pass suggestionsProps to ComposerSuggestions. The caller owns the draft and onSubmit callback; the hook handles prefix matching, option selection, keyboard navigation, and focus through the input ref. A local onKeyDown handler should return when event.defaultPrevented is true and ignore IME composition before submitting. Enter on an exact command without options falls through to the caller. Command execution and availability belong to the application.',
      },
    },
  },
} satisfies Meta<typeof CommandComposer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Commands: Story = {};
/** A command that takes options lists them next. */
export const CommandOptions: Story = { args: { initialValue: '/review ' } };
/** Nothing matches, so no list opens. */
export const NoMatch: Story = { args: { initialValue: '/unknown' } };
/** With commands off, a slash is plain text. */
export const Disabled: Story = { args: { enabled: false } };
/** A long list scrolls inside the composer. */
export const LongList: Story = {
  play: async ({ canvasElement }) => {
    const list = within(canvasElement).getByRole('listbox');
    const viewport = list.closest<HTMLElement>('[role="presentation"]')?.parentElement;
    if (!viewport) throw new Error('Expected the suggestion list scroll viewport');
    await expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    await expect(viewport.scrollWidth).toBe(viewport.clientWidth);
    await expect(getComputedStyle(viewport).overscrollBehaviorX).toBe('auto');
    await expect(getComputedStyle(viewport).overscrollBehaviorY).toBe('contain');
  },
  args: {
    commands: Array.from({ length: 500 }, (_, index) => ({
      name: `command-${index + 1}`,
      description: 'A command with a long description that should stay within the composer on narrow screens',
    })),
  },
};
