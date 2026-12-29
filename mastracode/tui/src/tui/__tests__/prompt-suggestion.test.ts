import { Container } from '@earendil-works/pi-tui';
import type { Terminal } from '@earendil-works/pi-tui';
import type { MastraDBMessage } from '@mastra/core/agent';
import xterm from '@xterm/headless';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CustomEditor } from '../components/custom-editor.js';
import { MastraTUI } from '../prompt-slot.js';
import { showPromptSuggestion, showSavedPromptSuggestion } from '../prompt-suggestion.js';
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

  const draw = async () => {
    (ui as unknown as { doRender(): void }).doRender();
    await output;
  };
  const rowsOnScreen = () =>
    Array.from(
      { length: rows },
      (_, row) => screen.buffer.active.getLine(screen.buffer.active.baseY + row)?.translateToString(true) ?? '',
    );
  return {
    editor,
    render: draw,
    send: async (data: string) => {
      onInput?.(data);
      await draw();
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
});

describe('when the suggestion holds terminal escape sequences', () => {
  it('shows it and fills it in without them', async () => {
    input = createInput();
    input.editor.setPromptSuggestion('Run\x1b[2J\x1b[H the \x1b[31mtests\x1b[0m\x07 again\x9b1A');
    await input.render();

    expect(input.inputRow()).toMatch(/→ Run the tests again\s*$/);

    await input.send('\t');
    expect(input.editor.getText()).toBe('Run the tests again');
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

    for (const _ of 'Run the tests again') await input.send('\x7f');
    expect(input.editor.getText()).toBe('');
    expect(input.inputRow()).toMatch(/→ Run the tests again\s*$/);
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

function message(
  id: string,
  role: MastraDBMessage['role'] = 'assistant',
  metadata?: MastraDBMessage['content']['metadata'],
): MastraDBMessage {
  return { id, role, createdAt: new Date(0), content: { format: 2, parts: [{ type: 'text', text: id }], metadata } };
}

/** What the TUI holds when the session pushes a `prompt_suggestion` event, over a thread whose last message is `reply-1`. */
function createState(
  editor: Pick<CustomEditor, 'setPromptSuggestion'> = { setPromptSuggestion: vi.fn() },
  {
    threadId = 'thread-1',
    messages = [message('reply-1')],
    mastra = {} as Record<string, unknown>,
  }: { threadId?: string; messages?: MastraDBMessage[]; mastra?: Record<string, unknown> } = {},
) {
  return {
    editor,
    session: {
      thread: {
        getId: () => threadId,
        listActiveMessages: async ({ limit = messages.length } = {}) => messages.slice(-limit),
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

describe('when something nobody wrote follows the reply', () => {
  it('still offers the suggestion after a goal reminder and a completion check', async () => {
    const state = createState(undefined, {
      messages: [
        message('reply-1'),
        message('reminder', 'signal', { signal: { type: 'system-reminder' } }),
        message('check', 'assistant', { completionResult: { passed: false } }),
      ],
    });

    await showPromptSuggestion(state, pushed('Run the tests again'));

    expect(state.editor.setPromptSuggestion).toHaveBeenCalledWith('Run the tests again');
  });
});

describe('when the pushed suggestion does not apply', () => {
  it('drops it once someone sent a message during a live session', async () => {
    const state = createState(undefined, {
      messages: [message('reply-1'), message('typed', 'signal', { signal: { type: 'user' } })],
    });

    await showPromptSuggestion(state, pushed('Run the tests again'));

    expect(state.editor.setPromptSuggestion).not.toHaveBeenCalled();
  });

  it('drops a suggestion for another thread', async () => {
    const state = createState();

    await showPromptSuggestion(state, pushed('Run the tests again', { threadId: 'thread-2' }));

    expect(state.editor.setPromptSuggestion).not.toHaveBeenCalled();
  });

  it('drops one that follows an older message than the last', async () => {
    const state = createState(undefined, { messages: [message('reply-1'), message('reply-2')] });

    await showPromptSuggestion(state, pushed('Run the tests again', { afterMessageId: 'reply-1' }));

    expect(state.editor.setPromptSuggestion).not.toHaveBeenCalled();
  });

  it('drops a late one for the thread left with /new', async () => {
    // /new keeps the old thread id until the first message creates the new thread.
    const state = { ...createState(), pendingNewThread: true };

    await showPromptSuggestion(state, pushed('Run the tests again'));

    expect(state.editor.setPromptSuggestion).not.toHaveBeenCalled();
  });

  it('drops it while a run is active', async () => {
    const state = { ...createState(), agentRunStartedAt: Date.now() };

    await showPromptSuggestion(state, pushed('Run the tests again'));

    expect(state.editor.setPromptSuggestion).not.toHaveBeenCalled();
  });

  it('drops it when a run starts while the last message is read', async () => {
    const state = createState();

    const showing = showPromptSuggestion(state, pushed('Run the tests again'));
    state.agentRunStartedAt = Date.now();
    await showing;

    expect(state.editor.setPromptSuggestion).not.toHaveBeenCalled();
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

const saved = { promptSuggestion: { text: 'Ship it', afterMessageId: 'reply-1' } };

describe('when a thread is resumed', () => {
  it('shows the suggestion saved on the thread when it follows the last message', async () => {
    const state = createState(undefined, { mastra: saved });

    await showSavedPromptSuggestion(state);

    expect(state.editor.setPromptSuggestion).toHaveBeenCalledWith('Ship it');
  });

  it('shows nothing when newer messages follow the saved suggestion', async () => {
    const state = createState(undefined, { messages: [message('reply-1'), message('reply-2')], mastra: saved });

    await showSavedPromptSuggestion(state);

    expect(state.editor.setPromptSuggestion).not.toHaveBeenCalled();
  });
});

describe('when suggestions are turned off in /settings', () => {
  it('shows neither a pushed nor a saved suggestion', async () => {
    const state = { ...createState(undefined, { mastra: saved }), promptSuggestionsEnabled: false };

    await showPromptSuggestion(state, pushed('Run the tests again'));
    await showSavedPromptSuggestion(state);

    expect(state.editor.setPromptSuggestion).not.toHaveBeenCalled();
  });
});
