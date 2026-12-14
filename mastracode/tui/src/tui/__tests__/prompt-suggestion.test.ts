import { Container } from '@earendil-works/pi-tui';
import type { Terminal } from '@earendil-works/pi-tui';
import xterm from '@xterm/headless';
import { afterEach, describe, expect, it } from 'vitest';

import { CustomEditor } from '../components/custom-editor.js';
import { MastraTUI } from '../prompt-slot.js';
import { clearPromptSuggestion, showPromptSuggestion, showSavedPromptSuggestion } from '../prompt-suggestion.js';
import { getEditorTheme, theme } from '../theme.js';

/** The input box drawn by the real renderer into a headless terminal. */
function createInput({ cols = 60, rows = 8 } = {}) {
  const screen = new xterm.Terminal({ cols, rows, allowProposedApi: true });
  let onInput: ((data: string) => void) | undefined;
  let output = Promise.resolve();
  const terminal = {
    start: (input: (data: string) => void) => void (onInput = input),
    stop() {},
    async drainInput() {},
    write: (data: string) => {
      output = output.then(() => new Promise<void>(resolve => screen.write(data, resolve)));
      if (!data.includes('\x1b[6n')) return;
      output = output.then(() => onInput?.(`\x1b[${screen.buffer.active.cursorY + 1};1R`));
    },
    columns: cols,
    rows,
    kittyProtocolActive: false,
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
  } satisfies Terminal;

  const ui = new MastraTUI(terminal);
  const editor = new CustomEditor(ui, getEditorTheme());
  const container = new Container();
  container.addChild(editor);
  ui.addChild(container);
  ui.setFocus(editor);
  ui.start();

  const rowsOnScreen = () =>
    Array.from(
      { length: rows },
      (_, row) => screen.buffer.active.getLine(screen.buffer.active.baseY + row)?.translateToString(true) ?? '',
    );
  return {
    editor,
    render: async () => {
      (ui as unknown as { doRender(): void }).doRender();
      await output;
    },
    send: async (data: string) => {
      onInput?.(data);
      (ui as unknown as { doRender(): void }).doRender();
      await output;
    },
    rows: rowsOnScreen,
    inputRow: () => rowsOnScreen().find(row => row.includes('→')) ?? '',
    /** The foreground color of the first on-screen occurrence of `text`, offset by `at` columns. */
    colorAt: (text: string, at = 0) => {
      const rowIndex = rowsOnScreen().findIndex(row => row.includes(text));
      const line = screen.buffer.active.getLine(screen.buffer.active.baseY + rowIndex);
      const cell = line?.getCell(line.translateToString(true).indexOf(text) + at);
      return cell?.isFgRGB() ? `#${cell.getFgColor().toString(16).padStart(6, '0')}` : undefined;
    },
    stop: () => ui.stop(),
  };
}

let input: ReturnType<typeof createInput> | undefined;
afterEach(() => {
  input?.stop();
  input = undefined;
});

describe('when the input is empty and a suggestion is set', () => {
  it('shows the suggestion dimmed after the prompt glyph', async () => {
    input = createInput();
    input.editor.setPromptSuggestion('Run the tests again');
    await input.render();

    expect(input.inputRow()).toMatch(/→ Run the tests again\s*$/);
    // The first character carries the cursor; the rest is in the muted color.
    expect(input.colorAt('Run the tests again', 1)).toBe(theme.getTheme().muted.toLowerCase());
    expect(input.editor.getText()).toBe('');
  });

  it('fills the input with it on Tab, in the text color', async () => {
    input = createInput();
    input.editor.setPromptSuggestion('Run the tests again');
    await input.render();

    await input.send('\t');

    expect(input.editor.getText()).toBe('Run the tests again');
    expect(input.inputRow()).toMatch(/→ Run the tests again\s*$/);
    expect(input.colorAt('Run the tests again', 1)).toBe(theme.getTheme().text.toLowerCase());
  });

  it('offers it again once the filled-in text is erased', async () => {
    input = createInput();
    input.editor.setPromptSuggestion('Run');
    await input.render();

    await input.send('\t');
    for (const _ of 'Run') await input.send('\x7f');

    expect(input.editor.getText()).toBe('');
    expect(input.inputRow()).toMatch(/→ Run\s*$/);
  });

  it('shows only the first line of a multi-line suggestion', async () => {
    input = createInput();
    input.editor.setPromptSuggestion('Ship it\nand tag the release');
    await input.render();

    expect(input.inputRow()).toMatch(/→ Ship it\s*$/);
    expect(input.rows().join('\n')).not.toContain('tag the release');
  });
});

describe('when the suggestion is wider than the input', () => {
  it('cuts it with an ellipsis on the input row', async () => {
    input = createInput({ cols: 30 });
    input.editor.setPromptSuggestion('Please also update the changelog and the migration guide');
    await input.render();

    const row = input.inputRow();
    expect(row).toContain('→ Please also update');
    expect(row).toContain('…');
    expect(input.rows().join('\n')).not.toContain('migration guide');
  });
});

describe('when the person types before accepting', () => {
  it('hides the suggestion while there is text and offers it again once the input is empty', async () => {
    input = createInput();
    input.editor.setPromptSuggestion('Run the tests again');
    await input.render();

    await input.send('n');
    expect(input.inputRow()).toMatch(/→ n\s*$/);

    await input.send('\x7f');
    expect(input.editor.getText()).toBe('');
    expect(input.inputRow()).toContain('Run the tests again');

    await input.send('\t');
    expect(input.editor.getText()).toBe('Run the tests again');
  });
});

describe('when the suggestion is removed', () => {
  it('shows the empty input again', async () => {
    input = createInput();
    input.editor.setPromptSuggestion('Run the tests again');
    await input.render();

    input.editor.setPromptSuggestion(undefined);
    await input.render();

    expect(input.inputRow()).toMatch(/→\s*$/);
  });
});

/** What the TUI holds when the session pushes a `prompt_suggestion` event, over a thread whose last message is `reply-1`. */
function createState(
  editor: CustomEditor,
  { threadId = 'thread-1', lastMessageId = 'reply-1', mastra = {} as Record<string, unknown> } = {},
) {
  return {
    editor,
    session: {
      thread: {
        getId: () => threadId,
        listActiveMessages: async () => [{ id: lastMessageId }],
        getSetting: async ({ key }: { key: string }) => (key === 'mastra' ? mastra : undefined),
      },
    },
    promptSuggestionsEnabled: true,
    agentRunStartedAt: undefined as number | undefined,
    pendingNewThread: false,
  };
}

const pushed = (text: string, { threadId = 'thread-1', afterMessageId = 'reply-1' } = {}) => ({
  threadId,
  text,
  afterMessageId,
});

describe('when the session pushes a suggestion and the input is empty', () => {
  it('shows it in the input', async () => {
    input = createInput();
    const state = createState(input.editor);

    await showPromptSuggestion(state, pushed('Run the tests again'));
    await input.render();

    expect(input.inputRow()).toMatch(/→ Run the tests again\s*$/);
  });

  it('replaces an older suggestion with the newer one', async () => {
    input = createInput();
    const state = createState(input.editor);

    await showPromptSuggestion(state, pushed('Old suggestion'));
    await showPromptSuggestion(state, pushed('New suggestion'));

    expect(input.editor.getPromptSuggestion()).toBe('New suggestion');
  });
});

describe('when the pushed suggestion does not apply', () => {
  it('drops a suggestion for another thread', async () => {
    input = createInput();
    const state = createState(input.editor);

    await showPromptSuggestion(state, pushed('Run the tests again', { threadId: 'thread-2' }));

    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });

  it('drops one that follows an older message than the last', async () => {
    input = createInput();
    const state = createState(input.editor, { lastMessageId: 'reply-2' });

    await showPromptSuggestion(state, pushed('Run the tests again', { afterMessageId: 'reply-1' }));

    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });

  it('drops a late one for the thread left with /new', async () => {
    input = createInput();
    // /new keeps the old thread id until the first message creates the new thread.
    const state = { ...createState(input.editor), pendingNewThread: true };

    await showPromptSuggestion(state, pushed('Run the tests again'));

    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });

  it('drops it while a run is active', async () => {
    input = createInput();
    const state = { ...createState(input.editor), agentRunStartedAt: Date.now() };

    await showPromptSuggestion(state, pushed('Run the tests again'));

    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });

  it('drops it when a run starts while the last message is read', async () => {
    input = createInput();
    const state = createState(input.editor);

    const showing = showPromptSuggestion(state, pushed('Run the tests again'));
    state.agentRunStartedAt = Date.now();
    await showing;

    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });
});

describe('when a suggestion arrives while the person is typing', () => {
  it('waits while the person has typed and shows it once the input is empty', async () => {
    input = createInput();
    const state = createState(input.editor);

    await input.send('f');
    await showPromptSuggestion(state, pushed('Run the tests again'));
    await input.render();
    expect(input.inputRow()).toMatch(/→ f\s*$/);

    await input.send('\x7f');
    expect(input.inputRow()).toContain('Run the tests again');
  });
});

describe('when the next run starts', () => {
  it('removes the shown suggestion', async () => {
    input = createInput();
    const state = createState(input.editor);
    await showPromptSuggestion(state, pushed('Run the tests again'));

    clearPromptSuggestion(state);
    await input.render();

    expect(input.inputRow()).toMatch(/→\s*$/);
  });
});

describe('when a thread is resumed', () => {
  const saved = { promptSuggestion: { text: 'Ship it', afterMessageId: 'reply-1' } };

  it('shows the suggestion saved on the thread when it follows the last message', async () => {
    input = createInput();
    const state = createState(input.editor, { mastra: saved });

    await showSavedPromptSuggestion(state);

    expect(input.editor.getPromptSuggestion()).toBe('Ship it');
  });

  it('shows nothing when newer messages follow the saved suggestion', async () => {
    input = createInput();
    const state = createState(input.editor, { lastMessageId: 'reply-2', mastra: saved });

    await showSavedPromptSuggestion(state);

    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });

  it('shows nothing when suggestions are off', async () => {
    input = createInput();
    const state = { ...createState(input.editor, { mastra: saved }), promptSuggestionsEnabled: false };

    await showSavedPromptSuggestion(state);

    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });
});

describe('when suggestions are turned off in /settings', () => {
  it('shows nothing the session pushes', async () => {
    input = createInput();
    const state = { ...createState(input.editor), promptSuggestionsEnabled: false };

    await showPromptSuggestion(state, pushed('Run the tests again'));

    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });
});
