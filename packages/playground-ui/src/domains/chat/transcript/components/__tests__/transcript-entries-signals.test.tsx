// @vitest-environment jsdom
import type { MastraDBMessage } from '@mastra/core/agent-controller';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TimelineEntry } from '../../services/transcript';
import { TranscriptEntries } from '../transcript-entries';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const noop = () => {};

function contextSignal(id: string, stateId = 'knowledge-scopes'): TimelineEntry {
  return {
    kind: 'message',
    id,
    message: {
      id,
      role: 'signal',
      createdAt: new Date('2026-07-15T10:00:00.000Z'),
      content: {
        format: 2,
        parts: [{ type: 'text', text: '<knowledge-scopes>...</knowledge-scopes>' }],
        metadata: {
          signal: { id, type: 'state', tagName: stateId, metadata: { state: { id: stateId, mode: 'snapshot' } } },
        },
      },
    },
  };
}

function streamingReply(id: string, reasoning: string): TimelineEntry {
  const parts: MastraDBMessage['content']['parts'] = [
    { type: 'reasoning', reasoning, details: [] },
    {
      type: 'tool-invocation',
      toolInvocation: { state: 'call', toolCallId: 'call-1', toolName: 'view', args: { path: 'src/refunds.ts' } },
    },
  ];
  return {
    kind: 'message',
    id,
    streaming: true,
    message: {
      id,
      role: 'assistant',
      createdAt: new Date('2026-07-15T10:00:00.000Z'),
      content: { format: 2, parts },
    },
  };
}

describe('a streaming reply led by a context signal', () => {
  it('keeps an expanded live stretch behind the reveal clock', () => {
    vi.useFakeTimers();
    const reasoning = `Checking the refund rule. ${Array.from({ length: 60 }, (_, index) => `step${index}`).join(' ')}`;
    const { container } = render(
      <TranscriptEntries
        entries={[contextSignal('sig'), streamingReply('assistant-1', reasoning)]}
        running
        onApprove={noop}
        onRespond={noop}
      />,
    );

    const line = () => container.querySelector<HTMLElement>('[data-slot="activity-stretch"]');
    for (let frames = 0; frames < 30 && !line()?.querySelector('button'); frames++) {
      act(() => void vi.advanceTimersByTime(16));
    }

    const trigger = line()?.querySelector('button');
    expect(trigger).not.toBeNull();
    fireEvent.click(trigger as HTMLButtonElement);

    const content = () => line()?.textContent ?? '';
    for (let frames = 0; frames < 20 && !content().includes('Checking'); frames++) {
      act(() => void vi.advanceTimersByTime(16));
    }

    expect(content()).toContain('Checking');
    expect(content()).not.toContain('step59');
    expect(screen.queryByText(/step59/)).toBeNull();
  });
});
