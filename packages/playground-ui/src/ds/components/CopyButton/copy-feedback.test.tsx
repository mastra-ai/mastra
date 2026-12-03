// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { CopyTooltip } from './copy-feedback';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';

afterEach(() => {
  cleanup();
});

function CopyId() {
  const { status, handleCopy } = useCopyToClipboard({ text: 'trace_1', label: 'trace ID' });
  return (
    <CopyTooltip status={status} label="trace ID" openOnCopy>
      <button onClick={handleCopy}>trace_1</button>
    </CopyTooltip>
  );
}

describe('CopyTooltip that opens on copy', () => {
  it('closes on Escape while it says "Trace ID copied", and opens again for the next copy', async () => {
    const user = userEvent.setup();
    render(<CopyId />);
    const button = screen.getByRole('button', { name: 'trace_1' });

    await user.click(button);
    expect(await screen.findByRole('tooltip', { name: 'Trace ID copied' })).toBeTruthy();

    await user.keyboard('{Escape}');
    // Well before the copied state would end on its own.
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull(), { timeout: 500 });

    await user.click(button);
    expect(await screen.findByRole('tooltip', { name: 'Trace ID copied' })).toBeTruthy();
    expect(await navigator.clipboard.readText()).toBe('trace_1');
  });
});
