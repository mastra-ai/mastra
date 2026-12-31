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
  it('starts the line with a glyph and says "Thinking" between calls', () => {
    renderFold({ live: true });
    expect(glyphBefore('Thinking')).toBe(true);
    expect(screen.getByRole('group', { name: 'Thinking' })).toBeTruthy();
  });

  it('says the same words when only the changed part rolls', () => {
    renderFold({ live: true, calm: true, calls: [read('a.ts', 'running')] });
    expect(screen.getByRole('group', { name: 'Reading a.ts' })).toBeTruthy();
    expect(screen.getByText('a.ts')).toBeTruthy();
  });

  it('leaves the glyph out and keeps naming the latest call when calm', () => {
    renderFold({ live: true, calm: true });
    expect(glyphBefore('Reading')).toBe(false);
    expect(screen.getByRole('group', { name: 'Reading b.ts' })).toBeTruthy();
  });
});
