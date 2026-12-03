import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { describe, expect, it } from 'vitest';

import { managedAgentTranscript } from '../managedAgentTranscript';
import type { TranscriptState } from '@/domains/chat/transcript/services/transcript';

const user: MastraDBMessage = {
  id: 'm1',
  role: 'user',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  threadId: 't1',
  content: { format: 2, parts: [{ type: 'text', text: 'write a file' }] },
};

const awaitingApproval: MastraDBMessage = {
  id: 'm2',
  role: 'assistant',
  createdAt: new Date('2026-01-01T00:00:01Z'),
  threadId: 't1',
  content: {
    format: 2,
    parts: [
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'call', toolCallId: 'call-1', toolName: 'writeFile', args: { path: 'a.txt' } },
      },
    ],
    metadata: { pendingToolApprovals: { 'call-1': { toolCallId: 'call-1', toolName: 'writeFile', args: {} } } },
  },
};

const kinds = (state: ReturnType<typeof managedAgentTranscript>) => state.entries.map(entry => entry.kind);

describe('managedAgentTranscript', () => {
  it('builds message entries and pending approval prompts from stored messages', () => {
    const state = managedAgentTranscript({ messages: [user, awaitingApproval], threadId: 't1', running: false });
    expect(kinds(state)).toEqual(['message', 'message', 'approval']);
    expect(state.threadId).toBe('t1');
    expect(state.pending).toBe(false);
  });

  it('drops prompts the user already answered', () => {
    const state = managedAgentTranscript({
      messages: [user, awaitingApproval],
      running: true,
      resolvedPrompts: new Set(['approval-call-1']),
    });
    expect(kinds(state)).toEqual(['message', 'message']);
    expect(state.pending).toBe(true);
  });

  it('appends local notices after the thread', () => {
    const state = managedAgentTranscript({
      messages: [user],
      running: false,
      notices: [{ kind: 'notice', id: 'n1', level: 'error', text: 'Send failed' }],
    });
    expect(kinds(state)).toEqual(['message', 'notice']);
  });

  describe('a run that failed', () => {
    const overloaded = { name: 'AI_APICallError', message: 'The model is overloaded' };
    const saved: MastraDBMessage = {
      id: 'm2',
      role: 'assistant',
      createdAt: new Date('2026-01-01T00:00:01Z'),
      threadId: 't1',
      content: {
        format: 2,
        parts: [
          { type: 'text', text: 'Here is the first half' },
          { type: 'error', error: overloaded },
        ],
        metadata: { runId: 'run-1' },
      },
    };
    // What useChat builds from the run's error chunk, live or replayed when the thread opens.
    const notice = (runId: string): MastraDBMessage => ({
      id: `error-${runId}`,
      role: 'assistant',
      createdAt: new Date('2026-01-01T00:00:02Z'),
      threadId: 't1',
      content: {
        format: 2,
        parts: [{ type: 'text', text: overloaded.message }],
        metadata: { runId, status: 'error' },
      },
    });
    const shown = (state: TranscriptState) =>
      state.entries.map(entry => (entry.kind === 'message' ? entry.message.id : entry.kind));

    it('shows why once, as saved, when history holds the failure', () => {
      const state = managedAgentTranscript({ messages: [user, saved, notice('run-1')], running: false });
      expect(shown(state)).toEqual(['m1', 'm2']);
    });

    it('shows why as text while history does not hold the failure', () => {
      const state = managedAgentTranscript({ messages: [user, notice('run-1')], running: false });
      expect(shown(state)).toEqual(['m1', 'error-run-1']);
    });

    it('keeps why another run failed', () => {
      const state = managedAgentTranscript({ messages: [user, saved, notice('run-2')], running: false });
      expect(shown(state)).toEqual(['m1', 'm2', 'error-run-2']);
    });
  });
});
