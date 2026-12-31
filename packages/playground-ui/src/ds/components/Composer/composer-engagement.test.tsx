// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  Composer,
  ComposerActions,
  ComposerActionsDetail,
  ComposerActionsEnd,
  ComposerBox,
  ComposerInput,
} from './composer';

afterEach(() => {
  cleanup();
});

function ModelPicker() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!listRef.current?.contains(target) && !triggerRef.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, [open]);

  return (
    <>
      <button ref={triggerRef} type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        Model
      </button>
      {open && createPortal(<div ref={listRef} role="listbox" aria-label="Models" tabIndex={-1} />, document.body)}
    </>
  );
}

function ChatScreen() {
  return (
    <>
      <p>Transcript</p>
      <button type="button">Transcript link</button>
      <Composer aria-label="Message composer">
        <ComposerBox>
          <ComposerInput aria-label="Message" placeholder="Ask Mastra Code" />
          <ComposerActions>
            <button type="button">Attach</button>
            <ComposerActionsDetail>
              <ModelPicker />
            </ComposerActionsDetail>
          </ComposerActions>
        </ComposerBox>
      </Composer>
    </>
  );
}

const composer = () => screen.getByRole('form', { name: 'Message composer' });

describe('Composer engagement', () => {
  it('is engaged once the input is focused', async () => {
    render(<ChatScreen />);
    expect(composer().dataset.engaged).toBeUndefined();

    await userEvent.click(screen.getByRole('textbox', { name: 'Message' }));

    expect(composer().dataset.engaged).toBe('true');
  });

  it('does not open when a one-line action is pressed', async () => {
    render(<ChatScreen />);

    await userEvent.click(screen.getByRole('button', { name: 'Attach' }));

    expect(composer().dataset.engaged).toBeUndefined();
  });

  it('closes after a click outside the composer', async () => {
    render(<ChatScreen />);
    await userEvent.click(screen.getByRole('textbox', { name: 'Message' }));

    await userEvent.click(screen.getByText('Transcript'));

    expect(composer().dataset.engaged).toBeUndefined();
  });

  it('stays open while moving between its own controls', async () => {
    render(<ChatScreen />);
    await userEvent.click(screen.getByRole('textbox', { name: 'Message' }));

    await userEvent.click(screen.getByRole('button', { name: 'Attach' }));

    expect(composer().dataset.engaged).toBe('true');
  });

  it('stays open while one of its pickers is open', async () => {
    render(<ChatScreen />);
    await userEvent.click(screen.getByRole('textbox', { name: 'Message' }));
    await userEvent.click(screen.getByRole('button', { name: 'Model' }));

    await userEvent.click(screen.getByRole('listbox', { name: 'Models' }));

    expect(composer().dataset.engaged).toBe('true');
  });

  it('closes when a click outside also dismisses its open picker', async () => {
    render(<ChatScreen />);
    await userEvent.click(screen.getByRole('textbox', { name: 'Message' }));
    await userEvent.click(screen.getByRole('button', { name: 'Model' }));

    await userEvent.click(screen.getByText('Transcript'));

    expect(screen.queryByRole('listbox', { name: 'Models' })).toBeNull();
    expect(composer().dataset.engaged).toBeUndefined();
  });

  it('closes when focus leaves by keyboard', async () => {
    render(<ChatScreen />);
    await userEvent.click(screen.getByRole('textbox', { name: 'Message' }));

    await userEvent.tab({ shift: true });

    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Transcript link' }));
    expect(composer().dataset.engaged).toBeUndefined();
  });

  it('stays open when the press that opened it began outside', async () => {
    function ReplyScreen() {
      const inputRef = useRef<HTMLTextAreaElement>(null);
      return (
        <>
          <button type="button" onPointerDown={() => inputRef.current?.focus()}>
            Reply
          </button>
          <Composer aria-label="Message composer">
            <ComposerBox>
              <ComposerInput ref={inputRef} aria-label="Message" placeholder="Ask Mastra Code" />
            </ComposerBox>
          </Composer>
        </>
      );
    }
    render(<ReplyScreen />);

    await userEvent.click(screen.getByRole('button', { name: 'Reply' }));

    expect(composer().dataset.engaged).toBe('true');
  });

  it('closes when a press lands in another composer on the page', async () => {
    render(
      <>
        <Composer aria-label="Thread composer">
          <ComposerBox>
            <ComposerInput aria-label="Thread message" placeholder="Reply" />
          </ComposerBox>
        </Composer>
        <Composer aria-label="Side composer">
          <ComposerBox>
            <ComposerActions>
              <button type="button">Side attach</button>
            </ComposerActions>
          </ComposerBox>
        </Composer>
      </>,
    );
    await userEvent.click(screen.getByRole('textbox', { name: 'Thread message' }));

    await userEvent.click(screen.getByRole('button', { name: 'Side attach' }));

    expect(screen.getByRole('form', { name: 'Thread composer' }).dataset.engaged).toBeUndefined();
  });

  it('behaves the same under StrictMode', async () => {
    render(
      <StrictMode>
        <ChatScreen />
      </StrictMode>,
    );

    await userEvent.click(screen.getByRole('textbox', { name: 'Message' }));
    expect(composer().dataset.engaged).toBe('true');

    await userEvent.click(screen.getByText('Transcript'));
    expect(composer().dataset.engaged).toBeUndefined();
  });
});

describe('Composer fit', () => {
  // jsdom has no layout: give the input a 200px line that fits 25 characters of text or placeholder.
  const restore: Array<() => void> = [];
  beforeEach(() => {
    const proto = HTMLTextAreaElement.prototype;
    for (const [name, get] of [
      ['clientWidth', () => 200],
      [
        'scrollWidth',
        function (this: HTMLTextAreaElement) {
          return Math.max(200, (this.value || this.placeholder).length * 8);
        },
      ],
    ] as const) {
      const previous = Object.getOwnPropertyDescriptor(proto, name);
      Object.defineProperty(proto, name, { configurable: true, get });
      restore.push(() => (previous ? Object.defineProperty(proto, name, previous) : delete (proto as never)[name]));
    }
  });
  afterEach(() => restore.splice(0).forEach(undo => undo()));

  const input = () => screen.getByRole('textbox', { name: 'Message' });

  it('stays one line when focused while the placeholder fits', async () => {
    render(<ChatScreen />);

    await userEvent.click(input());

    expect(composer().dataset.open).toBeUndefined();
  });

  it('opens once the draft no longer fits, and closes when it fits again', async () => {
    render(<ChatScreen />);
    await userEvent.click(input());

    await userEvent.type(input(), 'Short draft');
    expect(composer().dataset.open).toBeUndefined();

    await userEvent.type(input(), ' that keeps going past the actions');
    expect(composer().dataset.open).toBe('true');

    await userEvent.clear(input());
    expect(composer().dataset.open).toBeUndefined();
  });

  it('opens for a draft with a line break', async () => {
    render(<ChatScreen />);
    await userEvent.click(input());

    await userEvent.type(input(), 'a{Shift>}{Enter}{/Shift}b');

    expect(composer().dataset.open).toBe('true');
  });

  it('opens when the placeholder alone does not fit', () => {
    render(
      <Composer aria-label="Message composer">
        <ComposerBox>
          <ComposerInput aria-label="Message" placeholder="Ask Mastra Code anything about this repository" />
        </ComposerBox>
      </Composer>,
    );

    expect(composer().dataset.open).toBe('true');
  });

  it('opens when a model label that loads late leaves the placeholder too little room, and closes when it goes', async () => {
    // The end group takes 8px a character from the input's line.
    Object.defineProperty(HTMLTextAreaElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 200 - (document.querySelector('[data-slot="composer-actions-end"]')?.textContent?.length ?? 0) * 8,
    });
    const screenWith = (model: string) => (
      <Composer aria-label="Message composer">
        <ComposerBox>
          <ComposerInput aria-label="Message" placeholder="Ask Mastra Code" />
          <ComposerActions>
            <ComposerActionsEnd>{model && <span>{model}</span>}</ComposerActionsEnd>
          </ComposerActions>
        </ComposerBox>
      </Composer>
    );
    const { rerender } = render(screenWith(''));
    expect(composer().dataset.open).toBeUndefined();

    rerender(screenWith('GPT-4o Mini not configured'));
    await waitFor(() => expect(composer().dataset.open).toBe('true'));

    rerender(screenWith(''));
    await waitFor(() => expect(composer().dataset.open).toBeUndefined());
  });

  it('closes when a controlled draft is reset without typing', async () => {
    function ControlledScreen() {
      const [value, setValue] = useState('');
      return (
        <Composer aria-label="Message composer">
          <ComposerBox>
            <ComposerInput
              aria-label="Message"
              placeholder="Ask"
              value={value}
              onChange={e => setValue(e.target.value)}
            />
            <ComposerActions>
              <button type="button" onClick={() => setValue('')}>
                Send
              </button>
            </ComposerActions>
          </ComposerBox>
        </Composer>
      );
    }
    render(<ControlledScreen />);
    await userEvent.type(input(), 'A draft long enough to need its own row');
    expect(composer().dataset.open).toBe('true');

    await userEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(composer().dataset.open).toBeUndefined();
  });
});
