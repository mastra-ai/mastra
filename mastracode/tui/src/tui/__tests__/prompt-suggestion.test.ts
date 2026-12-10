import { Container } from '@earendil-works/pi-tui';
import type { Terminal } from '@earendil-works/pi-tui';
import xterm from '@xterm/headless';
import { afterEach, describe, expect, it } from 'vitest';

import { CustomEditor } from '../components/custom-editor.js';
import { MastraTUI } from '../prompt-slot.js';
import { cancelPromptSuggestion, requestPromptSuggestion } from '../prompt-suggestion.js';
import type { TuiSession } from '../runtime.js';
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
    expect(input.editor.getPromptSuggestion()).toBeUndefined();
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
  it('dismisses the suggestion, even once the input is empty again', async () => {
    input = createInput();
    input.editor.setPromptSuggestion('Run the tests again');
    await input.render();

    await input.send('n');
    expect(input.inputRow()).toMatch(/→ n\s*$/);

    await input.send('\x7f');
    expect(input.editor.getText()).toBe('');
    expect(input.inputRow()).not.toContain('Run the tests again');

    await input.send('\t');
    expect(input.editor.getText()).not.toBe('Run the tests again');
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

type Suggest = TuiSession['suggestNextPrompt'];

/** A session whose suggestion arrives when the test says so, recording each request's signal. */
function createSession() {
  const signals: AbortSignal[] = [];
  let answer: (text: string | null) => void = () => {};
  const suggestNextPrompt: Suggest = ({ abortSignal } = {}) => {
    if (abortSignal) signals.push(abortSignal);
    return new Promise(resolve => {
      answer = text => resolve(text === null ? null : { text, afterMessageId: 'msg-reply' });
    });
  };
  return {
    session: { suggestNextPrompt },
    signals,
    answer: async (text: string | null) => {
      answer(text);
      await new Promise(resolve => setTimeout(resolve, 0));
    },
  };
}

function createRequestState(editor: CustomEditor, session: { suggestNextPrompt: Suggest }) {
  return {
    editor,
    session,
    promptSuggestionsEnabled: true,
    promptSuggestionAbort: undefined as AbortController | undefined,
    agentRunStartedAt: undefined as number | undefined,
  };
}

describe('when a reply ends and the input is empty', () => {
  it('shows the suggestion the session returns', async () => {
    input = createInput();
    const remote = createSession();
    const state = createRequestState(input.editor, remote.session);

    requestPromptSuggestion(state);
    await remote.answer('Run the tests again');
    await input.render();

    expect(input.inputRow()).toMatch(/→ Run the tests again\s*$/);
    expect(state.promptSuggestionAbort).toBeUndefined();
  });

  it('keeps the input empty when the session has no suggestion', async () => {
    input = createInput();
    const remote = createSession();
    const state = createRequestState(input.editor, remote.session);

    requestPromptSuggestion(state);
    await remote.answer(null);
    await input.render();

    expect(input.inputRow()).toMatch(/→\s*$/);
  });
});

describe('when the suggestion arrives too late', () => {
  it('drops it once the person has typed', async () => {
    input = createInput();
    const remote = createSession();
    const state = createRequestState(input.editor, remote.session);

    requestPromptSuggestion(state);
    await input.send('f');
    await remote.answer('Run the tests again');
    await input.render();

    expect(input.inputRow()).toMatch(/→ f\s*$/);
    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });

  it('drops it once the next run has started', async () => {
    input = createInput();
    const remote = createSession();
    const state = createRequestState(input.editor, remote.session);

    requestPromptSuggestion(state);
    state.agentRunStartedAt = Date.now();
    await remote.answer('Run the tests again');

    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });

  it('drops a cancelled request and stops waiting for it', async () => {
    input = createInput();
    const remote = createSession();
    const state = createRequestState(input.editor, remote.session);

    requestPromptSuggestion(state);
    cancelPromptSuggestion(state);
    await remote.answer('Run the tests again');

    expect(remote.signals[0]?.aborted).toBe(true);
    expect(input.editor.getPromptSuggestion()).toBeUndefined();
  });

  it('keeps only the newest of two requests', async () => {
    input = createInput();
    const first = createSession();
    const second = createSession();
    const state = createRequestState(input.editor, first.session);

    requestPromptSuggestion(state);
    state.session = second.session;
    requestPromptSuggestion(state);
    await first.answer('Old suggestion');
    expect(input.editor.getPromptSuggestion()).toBeUndefined();

    await second.answer('New suggestion');
    expect(input.editor.getPromptSuggestion()).toBe('New suggestion');
    expect(first.signals[0]?.aborted).toBe(true);
  });
});

describe('when suggestions are turned off in /settings', () => {
  it('asks the session for nothing', async () => {
    input = createInput();
    const remote = createSession();
    const state = { ...createRequestState(input.editor, remote.session), promptSuggestionsEnabled: false };

    requestPromptSuggestion(state);

    expect(remote.signals).toHaveLength(0);
    expect(state.promptSuggestionAbort).toBeUndefined();
  });
});
