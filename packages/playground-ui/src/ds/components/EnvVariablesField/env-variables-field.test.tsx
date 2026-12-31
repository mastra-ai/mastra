// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../Tooltip';
import { EnvVariablesField } from './env-variables-field';
import { maskSecret } from './mask-secret';

const KEY = 'msk-3f9a1c7e2b5d8f4a6c0e5f3a';

beforeEach(() => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
});
afterEach(cleanup);

function CreatedKey() {
  const [revealed, setRevealed] = useState(false);
  return (
    <EnvVariablesField
      revealed={revealed}
      onRevealedChange={setRevealed}
      variables={[
        { name: 'MASTRA_GATEWAY_API_KEY', value: KEY, secret: true },
        { name: 'MASTRA_GATEWAY_URL', value: 'https://gateway-api.mastra.ai' },
      ]}
    />
  );
}

describe('EnvVariablesField', () => {
  it('copies only NAME= for a line to fill in, never the example', async () => {
    render(
      <TooltipProvider>
        <EnvVariablesField variables={[{ name: 'ANTHROPIC_API_KEY', example: 'sk-ant-…' }]} />
      </TooltipProvider>,
    );
    expect(screen.getByText('sk-ant-…')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Copy ANTHROPIC_API_KEY' }));

    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('ANTHROPIC_API_KEY='));
  });

  it('masks a secret until revealed, and copies it whole either way', async () => {
    render(
      <TooltipProvider>
        <CreatedKey />
      </TooltipProvider>,
    );
    expect(screen.queryByText(KEY)).toBeNull();
    expect(screen.getByText(maskSecret(KEY))).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Show key' }));
    expect(screen.getByText(KEY)).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Copy variables' }));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        `MASTRA_GATEWAY_API_KEY=${KEY}\nMASTRA_GATEWAY_URL=https://gateway-api.mastra.ai`,
      ),
    );
  });

  it('keeps the prefix and last four characters of a masked key', () => {
    expect(maskSecret(KEY)).toBe('msk-•••••••••5f3a');
  });

  it('hides a key in full when its prefix and last four would show all of it', () => {
    expect(maskSecret('prod-X7q9')).toBe('•••••••••');
  });
});
