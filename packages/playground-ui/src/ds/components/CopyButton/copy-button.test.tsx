// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopyButton } from './copy-button';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'execCommand');
});

function blockClipboard() {
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new DOMException('Blocked', 'NotAllowedError'));
  Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
}

describe('CopyButton', () => {
  it('renders as a round icon button when no size is given, not a padded pill', () => {
    render(<CopyButton content="A complete reply" label="message" />);

    expect(screen.getByRole('button', { name: 'Copy message' }).getAttribute('data-shape')).toBe('icon');
  });

  it('says what it copies, and what it copied, without closing its tooltip on the click', async () => {
    const user = userEvent.setup();
    render(<CopyButton content="https://studio.test/agents/chef/session" label="session URL" />);
    const button = screen.getByRole('button', { name: 'Copy session URL' });

    await user.hover(button);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Copy session URL');
    await user.click(button);

    expect(await screen.findByRole('tooltip', { name: 'Session URL copied' })).toBeTruthy();
    expect(await navigator.clipboard.readText()).toBe('https://studio.test/agents/chef/session');
    // Heard once, in the same words; the button keeps its name.
    await waitFor(() => expect(document.querySelector('[aria-live]')?.textContent).toBe('Session URL copied'));
    expect(screen.getByRole('button', { name: 'Copy session URL' })).toBeTruthy();
  });

  it('reads "Copy", then "Copied", when it has no label', async () => {
    const user = userEvent.setup();
    render(<CopyButton content="A complete reply" />);
    const button = screen.getByRole('button', { name: 'Copy' });

    await user.hover(button);
    await screen.findByRole('tooltip', { name: 'Copy' });
    await user.click(button);

    expect(await screen.findByRole('tooltip', { name: 'Copied' })).toBeTruthy();
  });

  it('says so in its tooltip when the browser blocks the copy', async () => {
    const user = userEvent.setup();
    blockClipboard();
    render(<CopyButton content="A complete reply" label="message" />);
    const button = screen.getByRole('button', { name: 'Copy message' });
    await user.hover(button);
    await screen.findByRole('tooltip');

    await user.click(button);

    expect(await screen.findByRole('tooltip', { name: 'Couldn’t copy message' })).toBeTruthy();
  });

  describe('with a label', () => {
    it('names what it copied when it has a label, with no tooltip needed', async () => {
      const user = userEvent.setup();
      render(
        <CopyButton content="The prompt" label="prompt">
          Copy prompt
        </CopyButton>,
      );

      await user.click(screen.getByRole('button', { name: 'Copy prompt' }));

      expect(await screen.findByRole('button', { name: 'Prompt copied' })).toBeTruthy();
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('reads "Copied" once copied when it has no label', async () => {
      const user = userEvent.setup();
      render(<CopyButton content="The prompt">Copy prompt</CopyButton>);

      await user.click(screen.getByRole('button', { name: 'Copy prompt' }));

      expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy();
      expect(await navigator.clipboard.readText()).toBe('The prompt');
    });

    it('reads "Failed" when the browser blocks the copy', async () => {
      const user = userEvent.setup();
      blockClipboard();
      render(<CopyButton content="The prompt">Copy prompt</CopyButton>);

      await user.click(screen.getByRole('button', { name: 'Copy prompt' }));

      expect(await screen.findByRole('button', { name: 'Failed' })).toBeTruthy();
    });
  });
});
