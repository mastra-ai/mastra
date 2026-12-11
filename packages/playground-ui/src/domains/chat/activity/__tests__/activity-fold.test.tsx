// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { ActivityFold } from '../components/activity-fold';
import type { ActivityCallState } from '../model/activity-members';

afterEach(cleanup);

const read = (path: string, status: ActivityCallState['status'] = 'done'): ActivityCallState => ({
  toolName: 'view',
  args: { path },
  status,
});

function renderFold(props: Partial<ComponentProps<typeof ActivityFold>>) {
  return render(
    <ActivityFold
      calls={[read('a.ts'), read('b.ts')]}
      live={false}
      open={false}
      onOpenChange={() => {}}
      foldable
      {...props}
    >
      <span>rows</span>
    </ActivityFold>,
  );
}

const glyphBefore = (label: string) => {
  const line = screen.getByText(label);
  const group = line.closest('[role=group]');
  return Array.from(group?.querySelectorAll('svg') ?? []).some(
    svg => svg.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
};

describe('ActivityFold', () => {
  it('starts the line with a glyph unless told to leave it out', () => {
    const { unmount } = renderFold({});
    expect(glyphBefore('Read files')).toBe(true);
    unmount();

    renderFold({ glyph: false });
    expect(glyphBefore('Read files')).toBe(false);
  });

  it('says "Thinking" between calls unless told to keep naming the latest call', () => {
    const { unmount } = renderFold({ live: true });
    expect(screen.getByRole('group', { name: 'Thinking' })).toBeTruthy();
    unmount();

    renderFold({ live: true, betweenCalls: 'latest-call' });
    expect(screen.getByRole('group', { name: 'Reading b.ts' })).toBeTruthy();
  });

  it('says the same words whichever way they roll', () => {
    renderFold({ live: true, rollChangedPart: true, calls: [read('a.ts', 'running')] });
    expect(screen.getByRole('group', { name: 'Reading a.ts' })).toBeTruthy();
    expect(screen.getByText('a.ts')).toBeTruthy();
  });

  it('is calm with one prop, and lets any part of calm be set back on its own', () => {
    const { unmount } = renderFold({ live: true, calm: true });
    expect(glyphBefore('Reading')).toBe(false);
    expect(screen.getByRole('group', { name: 'Reading b.ts' })).toBeTruthy();
    unmount();

    renderFold({ live: true, calm: true, glyph: true, betweenCalls: 'thinking' });
    expect(glyphBefore('Thinking')).toBe(true);
  });
});
