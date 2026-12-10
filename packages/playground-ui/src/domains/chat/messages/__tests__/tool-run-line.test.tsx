// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent/message-list';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';

import { MessageRow } from '../message-row';
import { AgentChatFeaturesProvider } from '@/domains/agents/chat/features';
import type { AgentChatFeatures } from '@/domains/agents/chat/features';
import { ChatRunningContext } from '@/domains/chat/context/chat-context';

afterEach(cleanup);

const WORDS: AgentChatFeatures = { toolActivity: { collapseFrom: 2, summary: 'words' } };

const read = (toolCallId: string, path: string): MastraMessagePart => ({
  type: 'tool-invocation',
  toolInvocation: { state: 'result', toolCallId, toolName: 'view', args: { path }, result: { ok: true } },
});

const reply = (parts: MastraMessagePart[]): MastraDBMessage => ({
  id: 'reply',
  role: 'assistant',
  createdAt: new Date('2026-12-10T10:00:00.000Z'),
  threadId: 'thread-1',
  resourceId: 'user-1',
  content: { format: 2, parts, metadata: { runId: 'run-1' } },
});

function renderReply(parts: MastraMessagePart[], running: boolean, features: AgentChatFeatures = WORDS) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <MastraReactProvider baseUrl="http://localhost:4111">
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentChatFeaturesProvider value={features}>
            <ChatRunningContext.Provider
              value={{ isRunning: running, activeRunId: 'run-1', cancelRun: () => {}, canSendWhileStreaming: false }}
            >
              <MessageRow message={reply(parts)} />
            </ChatRunningContext.Provider>
          </AgentChatFeaturesProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>,
  );
}

describe('the managed-agents line over a run of calls', () => {
  const calls = [read('a', 'src/a.ts'), read('b', 'src/b.ts')];

  it('keeps naming the latest call between calls while the run is still on them', () => {
    renderReply(calls, true);
    expect(screen.getByRole('group', { name: 'Reading src/b.ts' })).toBeTruthy();
  });

  it('says what they did once the answer starts after them', () => {
    renderReply([...calls, { type: 'text', text: 'Both files agree.' }], true);
    expect(screen.getByRole('group', { name: 'Read files' })).toBeTruthy();
  });

  it('says what they did once the run is over', () => {
    renderReply(calls, false);
    expect(screen.getByRole('group', { name: 'Read files' })).toBeTruthy();
  });
});

describe('toolActivity', () => {
  const three = [read('a', 'src/a.ts'), read('b', 'src/b.ts'), read('c', 'src/c.ts')];
  const rows = () => screen.queryAllByTestId('tool-badge');

  it('folds runs of 3 or more into "3 steps" when the host sets nothing', () => {
    renderReply(three, false, {});
    expect(screen.getByRole('group', { name: 'Tool group: 3 steps' })).toBeTruthy();
  });

  it('keeps a run of 2 as rows when the host sets nothing', () => {
    renderReply(three.slice(0, 2), false, {});
    expect(screen.queryByRole('group', { name: /^Tool group:/ })).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it('keeps every call its own row when it does not collapse', () => {
    renderReply(three, false, { toolActivity: { collapses: false, summary: 'words' } });
    expect(screen.queryByRole('group', { name: /^Tool group:/ })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Read files' })).toBeNull();
    expect(rows()).toHaveLength(3);
  });

  it('folds from the count it is given, still counting steps', () => {
    renderReply(three.slice(0, 2), false, { toolActivity: { collapseFrom: 2 } });
    expect(screen.getByRole('group', { name: 'Tool group: 2 steps' })).toBeTruthy();
  });

  it('says what the calls did with words, from the default count', () => {
    renderReply(three, false, { toolActivity: { summary: 'words' } });
    expect(screen.getByRole('group', { name: 'Read files' })).toBeTruthy();
  });
});

describe('the words line while a call runs', () => {
  const running = (toolCallId: string, command: string): MastraMessagePart => ({
    type: 'tool-invocation',
    toolInvocation: { state: 'call', toolCallId, toolName: 'execute_command', args: { command } },
  });
  const stdout: MastraMessagePart = { type: 'data-sandbox-stdout', data: { output: 'PASS billing.test.ts' } };

  it('stays live through sandbox output, which puts nothing on screen', () => {
    renderReply([read('a', 'src/a.ts'), running('b', 'pnpm test'), stdout], true);
    expect(screen.getByRole('group', { name: 'Running pnpm test' })).toBeTruthy();
  });

  it("draws in the chat's appearance: rows by default, inline when the chat asks", () => {
    const { unmount } = renderReply([read('a', 'src/a.ts'), read('b', 'src/b.ts')], false);
    expect(screen.getByRole('group', { name: 'Read files' }).getAttribute('data-appearance')).toBe('row');
    unmount();

    renderReply([read('a', 'src/a.ts'), read('b', 'src/b.ts')], false, { ...WORDS, activityAppearance: 'inline' });
    expect(screen.getByRole('group', { name: 'Read files' }).getAttribute('data-appearance')).toBe('inline');
  });
});

describe('a context signal beside the calls', () => {
  const scopes: MastraMessagePart = {
    type: 'data-signal',
    data: { id: 's1', type: 'state', tagName: 'knowledge-scopes', contents: 'Your session has access to: org' },
  };

  it('joins a run without counting toward it, so the step count matches the calls', () => {
    renderReply([scopes, read('a', 'src/a.ts'), read('b', 'src/b.ts')], false, {
      contextSignals: 'with-tools',
      toolActivity: { collapseFrom: 2 },
    });
    expect(screen.getByRole('group', { name: 'Tool group: 2 steps' })).toBeTruthy();
  });

  it('does not fold beside a single call', () => {
    renderReply([scopes, read('a', 'src/a.ts')], false, {
      contextSignals: 'with-tools',
      toolActivity: { collapseFrom: 2 },
    });
    expect(screen.queryByRole('group', { name: /^Tool group:/ })).toBeNull();
  });
});
