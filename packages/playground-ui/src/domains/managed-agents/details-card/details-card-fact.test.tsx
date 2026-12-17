// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DetailsCardFact } from './details-card-fact';
import { Button } from '@/ds/components/Button';

afterEach(cleanup);

describe('DetailsCardFact', () => {
  it('keeps numeric zero as a value', () => {
    render(<DetailsCardFact label="Runs" value={0} />);

    expect(screen.getByText('0').textContent).toBe('0');
  });

  it('leaves empty values out of the tab order and preserves custom controls', async () => {
    const user = userEvent.setup();
    const openProfile = vi.fn();
    render(
      <>
        <DetailsCardFact label="Unassigned" value="" />
        <DetailsCardFact
          label="Profile"
          value={
            <Button variant="ghost" size="sm" onClick={openProfile}>
              Open profile
            </Button>
          }
        />
      </>,
    );

    const button = screen.getByRole('button', { name: 'Open profile' });
    await user.tab();
    expect(document.activeElement).toBe(button);
    await user.keyboard('{Enter}');
    expect(openProfile).toHaveBeenCalledOnce();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
