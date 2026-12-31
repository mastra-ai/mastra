// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { TimelineEntry } from '../../services/transcript';
import { TranscriptEntries } from '../transcript-entries';
import { findAnnotatablePart } from '@/ds/components/ai/annotations/annotatable-selection';

const entry = (role: 'assistant' | 'system', text: string): TimelineEntry => ({
  kind: 'message',
  id: role,
  message: {
    id: role,
    role,
    createdAt: new Date('2026-07-15T10:00:00.000Z'),
    content: { format: 2, parts: [{ type: 'text', text }] },
  },
});

function annotatablePartOf(role: 'assistant' | 'system') {
  const { container } = render(
    <TranscriptEntries entries={[entry(role, 'the text')]} onApprove={() => {}} onRespond={() => {}} />,
  );
  const range = document.createRange();
  range.selectNodeContents(screen.getByText('the text'));
  return findAnnotatablePart(container, range);
}

describe('selecting transcript text to annotate', () => {
  describe('when the agent wrote it', () => {
    it('offers the passage', () => {
      expect(annotatablePartOf('assistant')).toBeDefined();
    });
  });

  describe('when it is a system message', () => {
    it('offers nothing', () => {
      expect(annotatablePartOf('system')).toBeUndefined();
    });
  });
});
