// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { PanelFrame } from './panel-frame';
import { PanelStack } from './panel-stack';

afterEach(cleanup);

function Notes() {
  const [note, setNote] = useState('');
  return <input aria-label="Note" value={note} onChange={event => setNote(event.target.value)} />;
}

function Panel({ full }: { full: boolean }) {
  return (
    <PanelStack card={{ 'aria-label': 'First card', role: 'group' }} full={full}>
      <PanelFrame subject="Subject" panels={<Notes />}>
        <p>Body</p>
      </PanelFrame>
    </PanelStack>
  );
}

describe('PanelStack', () => {
  it('puts the frame in the first card and its panels in cards after it', () => {
    render(<Panel full={false} />);
    const first = screen.getByRole('group', { name: 'First card' });
    const panel = screen.getByRole('textbox', { name: 'Note' });
    expect(within(first).getByText('Body')).toBeTruthy();
    expect(first.contains(panel)).toBe(false);
    expect(first.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('gives the first card the whole height without losing the state of the panels it hides', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Panel full={false} />);
    await user.type(screen.getByRole('textbox', { name: 'Note' }), 'folded');

    rerender(<Panel full />);
    expect(screen.getByRole('textbox', { name: 'Note' }).closest('.hidden')).toBeTruthy();

    rerender(<Panel full={false} />);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Note' }).value).toBe('folded');
    expect(screen.getByRole('textbox', { name: 'Note' }).closest('.hidden')).toBeNull();
  });

  it('draws the panels under the frame where no stack holds it', () => {
    render(
      <PanelFrame subject="Subject" panels={<p>Phases</p>}>
        <p>Body</p>
      </PanelFrame>,
    );
    const body = screen.getByText('Body');
    expect(body.compareDocumentPosition(screen.getByText('Phases')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
