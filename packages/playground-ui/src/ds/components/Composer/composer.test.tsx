// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FormEventHandler } from 'react';
import { createRef, useState } from 'react';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';

import { Composer, ComposerActions, ComposerAttachments, ComposerBox, ComposerInput, ComposerRing } from './composer';
import { ComposerHeader, ComposerHeaderActions, ComposerHeaderContent, ComposerHeaderRow } from './composer-header';

afterEach(() => {
  cleanup();
});

const ControlledComposer = () => {
  const [value, setValue] = useState('Hello');

  return (
    <Composer aria-label="Message composer">
      <ComposerAttachments aria-label="Attachments">
        <span>notes.txt</span>
      </ComposerAttachments>
      <ComposerBox>
        <ComposerInput
          aria-label="Message"
          value={value}
          onChange={event => {
            setValue(event.target.value);
          }}
        />
        <ComposerActions aria-label="Composer actions">
          <button type="submit">Send message</button>
        </ComposerActions>
      </ComposerBox>
    </Composer>
  );
};

function OptionalContext({ visible }: { visible: boolean }) {
  const [owned, setOwned] = useState(false);
  if (!visible) return null;

  return (
    <>
      <ComposerHeaderRow>
        <ComposerHeaderContent>{owned ? 'You own this session.' : "Sam's session"}</ComposerHeaderContent>
        <ComposerHeaderActions>
          <button type="button" onClick={() => setOwned(true)}>
            Take ownership
          </button>
        </ComposerHeaderActions>
      </ComposerHeaderRow>
      <ComposerHeaderRow>
        <ComposerHeaderContent>
          <label>
            <input type="checkbox" /> Review the plan
          </label>
        </ComposerHeaderContent>
      </ComposerHeaderRow>
    </>
  );
}

function ContextualComposer({
  visible,
  onSubmit,
  mode,
}: {
  visible: boolean;
  onSubmit: FormEventHandler<HTMLFormElement>;
  mode: 'conditional' | 'animated';
}) {
  return (
    <Composer onSubmit={onSubmit}>
      <ComposerHeader open={mode === 'conditional' || visible}>
        <OptionalContext visible={mode === 'animated' || visible} />
      </ComposerHeader>
      <ComposerBox>
        <ComposerInput name="message" aria-label="Message" />
        <ComposerActions>
          <button type="submit">Send message</button>
        </ComposerActions>
      </ComposerBox>
    </Composer>
  );
}

describe('Composer', () => {
  it.each(['conditional', 'animated'] as const)(
    'keeps the draft and focus when the %s header changes without submitting a message',
    async mode => {
      const messages: FormDataEntryValue[] = [];
      const onSubmit: FormEventHandler<HTMLFormElement> = event => {
        event.preventDefault();
        const message = new FormData(event.currentTarget).get('message');
        if (message !== null) messages.push(message);
      };
      const view = render(<ContextualComposer visible onSubmit={onSubmit} mode={mode} />);
      const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });

      await act(async () => {
        fireEvent.change(input, { target: { value: 'Please review this plan.' } });
        fireEvent.click(screen.getByRole('checkbox', { name: 'Review the plan' }));
        fireEvent.click(screen.getByRole('button', { name: 'Take ownership' }));
      });
      expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Review the plan' }).checked).toBe(true);
      expect(screen.getByText('You own this session.')).not.toBeNull();
      expect(messages).toEqual([]);

      await act(async () => input.focus());
      view.rerender(<ContextualComposer visible={false} onSubmit={onSubmit} mode={mode} />);

      expect(screen.queryByRole('checkbox')).toBeNull();
      expect(screen.getByRole('textbox', { name: 'Message' })).toBe(input);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe('Please review this plan.');

      fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
      expect(messages).toEqual(['Please review this plan.']);
    },
  );

  describe('when composed with all regions', () => {
    it('renders a semantic form with stable slots', () => {
      render(<ControlledComposer />);

      const form = screen.getByRole('form', { name: 'Message composer' });
      expect(form.getAttribute('data-slot')).toBe('composer');
      const attachments = screen.getByRole('region', { name: 'Attachments' });
      const box = document.querySelector('[data-slot="composer-box"]');
      assert(box);
      expect(attachments.getAttribute('data-slot')).toBe('composer-attachments');
      expect(attachments.parentElement).toBe(form);
      expect(box.parentElement).toBe(form);
      expect(attachments.nextElementSibling).toBe(box);
      expect(screen.getByRole('textbox', { name: 'Message' }).getAttribute('data-slot')).toBe('composer-input');
      expect(screen.getByRole('region', { name: 'Composer actions' }).getAttribute('data-slot')).toBe(
        'composer-actions',
      );
    });

    it('submits through the root form', () => {
      const onSubmit = vi.fn<(event: React.FormEvent<HTMLFormElement>) => void>(event => {
        event.preventDefault();
      });

      render(
        <Composer aria-label="Message composer" onSubmit={onSubmit}>
          <ComposerInput aria-label="Message" />
          <ComposerActions>
            <button type="submit">Send message</button>
          </ComposerActions>
        </Composer>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

      expect(onSubmit).toHaveBeenCalledOnce();
    });
  });

  describe('when the input is controlled', () => {
    it('updates from the caller change handler', () => {
      render(<ControlledComposer />);
      const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });

      fireEvent.change(input, { target: { value: 'Updated message' } });

      expect(input.value).toBe('Updated message');
    });

    it('forwards the textarea ref', () => {
      const ref = createRef<HTMLTextAreaElement>();

      render(
        <Composer>
          <ComposerInput ref={ref} aria-label="Message" />
        </Composer>,
      );

      expect(ref.current).toBe(screen.getByRole('textbox', { name: 'Message' }));
    });
  });

  describe('when the input viewport height is configured', () => {
    it('applies the limit to the scrolling viewport instead of the textarea', () => {
      render(
        <Composer>
          <ComposerInput aria-label="Message" maxHeight="16rem" />
        </Composer>,
      );

      const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
      const viewport = document.querySelector<HTMLElement>('[style*="max-height"]');
      assert(viewport);
      expect(viewport.style.maxHeight).toBe('16rem');
      expect(input.style.maxHeight).toBe('');
    });
  });

  describe('when optional regions are omitted', () => {
    it('renders only the provided input region', () => {
      render(
        <Composer aria-label="Message composer">
          <ComposerInput aria-label="Message" />
        </Composer>,
      );

      expect(screen.getByRole('textbox', { name: 'Message' })).not.toBeNull();
      expect(document.querySelector('[data-slot="composer-attachments"]')).toBeNull();
      expect(document.querySelector('[data-slot="composer-actions"]')).toBeNull();
    });
  });

  describe('when native presentation props are provided', () => {
    it('passes disabled and read-only state to the textarea', () => {
      render(
        <Composer>
          <ComposerInput aria-label="Message" disabled readOnly />
        </Composer>,
      );

      const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
      expect(input.disabled).toBe(true);
      expect(input.readOnly).toBe(true);
    });

    it('merges custom classes and native DOM props on every piece', () => {
      render(
        <Composer className="custom-root" data-testid="composer-root">
          <ComposerAttachments className="custom-attachments" data-testid="composer-attachments">
            Attachment
          </ComposerAttachments>
          <ComposerBox className="custom-box" data-testid="composer-box">
            <ComposerInput className="custom-input" data-testid="composer-input" />
            <ComposerActions className="custom-actions" data-testid="composer-actions">
              Actions
            </ComposerActions>
          </ComposerBox>
        </Composer>,
      );

      const root = screen.getByTestId('composer-root');
      const attachments = screen.getByTestId('composer-attachments');
      const box = screen.getByTestId('composer-box');
      const input = screen.getByTestId('composer-input');
      const actions = screen.getByTestId('composer-actions');
      assert(root.classList.contains('custom-root'));
      assert(attachments.classList.contains('custom-attachments'));
      assert(box.classList.contains('custom-box'));
      assert(input.classList.contains('custom-input'));
      assert(actions.classList.contains('custom-actions'));
    });
  });

  describe('when a sending pulse is active', () => {
    it('renders the controlled pulse as decorative content', () => {
      render(
        <Composer>
          <ComposerBox sendingPulseKey={2}>
            <ComposerInput aria-label="Message" />
          </ComposerBox>
        </Composer>,
      );

      const pulse = document.querySelector('[data-slot="composer-sending-pulse"]');
      assert(pulse);
      expect(pulse.getAttribute('aria-hidden')).toBe('true');
      expect(pulse.childElementCount).toBe(3);
    });
  });

  describe('when no sending pulse has been triggered', () => {
    it('omits the pulse content', () => {
      render(
        <Composer>
          <ComposerBox sendingPulseKey={0}>
            <ComposerInput aria-label="Message" />
          </ComposerBox>
        </Composer>,
      );

      expect(document.querySelector('[data-slot="composer-sending-pulse"]')).toBeNull();
    });
  });
});

function SuggestingComposer({ initial = '', suggestion }: { initial?: string; suggestion?: string }) {
  const [value, setValue] = useState(initial);
  const [sent, setSent] = useState<string>();
  return (
    <Composer
      onSubmit={event => {
        event.preventDefault();
        setSent(value);
      }}
    >
      <ComposerBox>
        <ComposerInput
          aria-label="Message"
          placeholder="Enter your message"
          value={value}
          onChange={event => setValue(event.target.value)}
          suggestion={suggestion}
          onAcceptSuggestion={setValue}
        />
      </ComposerBox>
      {sent !== undefined && <output>Sent: {sent}</output>}
    </Composer>
  );
}

describe('ComposerInput suggestion', () => {
  it('shows the suggested message in place of the placeholder, with how to use it', () => {
    render(<SuggestingComposer suggestion="The 3-day one" />);

    const input = screen.getByRole('textbox', { name: 'Message' });
    expect(input.getAttribute('placeholder')).toBe('The 3-day one');
    const hint = document.getElementById(input.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe('Press Tab to use the suggested message.');
  });

  it('fills the empty draft on Tab without sending it', async () => {
    const user = userEvent.setup();
    render(<SuggestingComposer suggestion="The 3-day one" />);
    const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });

    await user.click(input);
    await user.tab();

    expect(input.value).toBe('The 3-day one');
    expect(document.activeElement).toBe(input);
    expect(screen.queryByText(/^Sent:/)).toBeNull();
  });

  it('leaves Tab to move focus while the draft has text', async () => {
    const user = userEvent.setup();
    render(
      <>
        <SuggestingComposer initial="Two days" suggestion="The 3-day one" />
        <button type="button">After</button>
      </>,
    );
    const input = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });

    await user.click(input);
    await user.tab();

    expect(input.value).toBe('Two days');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'After' }));
  });

  it('stops announcing the Tab hint once the draft holds only spaces', () => {
    render(<SuggestingComposer initial="  " suggestion="The 3-day one" />);

    const input = screen.getByRole('textbox', { name: 'Message' });
    expect(input.getAttribute('aria-describedby')).toBeNull();
    expect(screen.queryByText('Press Tab to use the suggested message.')).toBeNull();
  });

  it('keeps the placeholder when there is no suggestion', () => {
    render(<SuggestingComposer />);

    const input = screen.getByRole('textbox', { name: 'Message' });
    expect(input.getAttribute('placeholder')).toBe('Enter your message');
    expect(input.getAttribute('aria-describedby')).toBeNull();
  });
});
