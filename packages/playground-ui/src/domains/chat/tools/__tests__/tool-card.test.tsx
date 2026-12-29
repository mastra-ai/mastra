// @vitest-environment jsdom
import { MastraReactProvider } from '@mastra/react';
import { useAgentMessages } from '@mastra/react/hooks/agents';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { useContext, useState } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MessageRow } from '../../messages/message-row';
import { AgentBadge } from '../badges/agent-badge';
import type { AgentMessage } from '../badges/agent-badge';
import type { SubAgentResult } from '../badges/recorded-sub-agent-messages';
import { ToolCard, ToolCardInner } from '../tool-card';
import type { ToolCardProps } from '../tool-card';
import { failedParentMessages, partialChildMessages, resumedChildMessages } from './fixtures/failed-delegation';
import { ChatAgentContext, ChatRunningContext } from '@/domains/chat/context/chat-context';
import { ToolCallProvider } from '@/domains/chat/context/tool-call-context';
import type { ToolPart } from '@/domains/chat/messages/renderers/tool-part';
import { readToolPart } from '@/domains/chat/messages/renderers/tool-part';
import { WORKSPACE_TOOLS } from '@/domains/chat/tools/workspace-tool-constants';
import { WorkflowRunContext, WorkflowRunProvider } from '@/domains/workflows';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';

const mcpEmptyHandlers = [
  http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })),
];

const queryClients = new Set<QueryClient>();

beforeEach(() => {
  server.use(...mcpEmptyHandlers);
});

afterEach(async () => {
  cleanup();
  for (const queryClient of queryClients) queryClient.clear();
  queryClients.clear();
  // Unmounting does not cancel React Query notifications already queued on timers.
  await new Promise(resolve => setTimeout(resolve, 0));
});

const Providers = ({ children }: { children: ReactNode }) => {
  const [queryClient] = useState(() => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClients.add(client);
    return client;
  });
  return (
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ChatAgentContext.Provider value={{ agentId: 'test-agent' }}>
            <ToolCallProvider
              approveToolcall={() => {}}
              declineToolcall={() => {}}
              approveToolcallGenerate={() => {}}
              declineToolcallGenerate={() => {}}
              approveNetworkToolcall={() => {}}
              declineNetworkToolcall={() => {}}
              isRunning={false}
              toolCallApprovals={{}}
              networkToolCallApprovals={{}}
            >
              {children}
            </ToolCallProvider>
          </ChatAgentContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>
  );
};

const renderToolCard = (props: ToolCardProps) => render(<ToolCard {...props} />, { wrapper: Providers });
const renderInRunningChat = (props: ToolCardProps) =>
  render(
    <ChatRunningContext.Provider value={{ isRunning: true, cancelRun: () => {}, canSendWhileStreaming: false }}>
      <ToolCard {...props} />
    </ChatRunningContext.Provider>,
    { wrapper: Providers },
  );
const renderLiveToolCard = (props: ToolCardProps) => <ToolCard {...props} />;

const ToolPartCard = ({ part }: { part: ToolPart }) => <ToolCard {...readToolPart(part)} />;

const ReloadedDelegation = () => {
  const { data } = useAgentMessages({ threadId: 'parent-thread', agentId: 'sup', memory: true });
  const message = data?.messages[0];
  return message ? <MessageRow message={message} /> : null;
};

/** Reads the live WorkflowRunContext result so the streaming wiring is observable. */
const WorkflowResultProbe = ({ onResult }: { onResult: (r: unknown) => void }) => {
  const { result } = useContext(WorkflowRunContext);
  onResult(result);
  return null;
};

const baseProps = (over: Partial<ToolCardProps>): ToolCardProps => ({
  toolName: 'genericTool',
  input: { q: 'x' },
  output: { ok: true },
  toolCallId: 'call-1',
  state: 'output-available',
  metadata: { mode: 'stream' },
  ...over,
});

/** A delegation as it streams: the sub-agent's messages grow in the output of a call that has not returned. */
const delegation = (output: SubAgentResult): ToolCardProps =>
  baseProps({ toolName: 'agent-head', state: 'partial-call', output });

const agentBody = () => {
  const badge = screen.getByTestId('agent-badge');
  const fold = within(badge).queryByRole('button', { name: /head/, expanded: false });
  if (fold) fireEvent.click(fold);
  return badge.textContent;
};

describe('ToolCard dispatch', () => {
  it('hides updateWorkingMemory tool calls', () => {
    const { container } = renderToolCard(baseProps({ toolName: 'updateWorkingMemory' }));
    expect(container.textContent).toBe('');
  });

  describe('when the submit_plan tool has completed', () => {
    it('routes the result to the submitted plan card', () => {
      renderToolCard(
        baseProps({
          toolName: 'submit_plan',
          output: {
            content: 'Plan approved.',
            submittedPlan: {
              title: 'Ship the feature',
              path: '.mastracode/plans/ship-feature.md',
              plan: '## Implementation\n\nBuild and verify the feature.',
            },
          },
        }),
      );

      expect(screen.getByRole('group', { name: 'Submitted plan' })).toBeTruthy();
      expect(screen.getByRole('heading', { name: 'Ship the feature' })).toBeTruthy();
    });
  });

  describe('when tool model output contains image media', () => {
    it('renders every generated image beside the tool card', () => {
      renderToolCard(
        baseProps({
          modelOutput: {
            type: 'content',
            value: [
              { type: 'media', data: 'https://example.com/generated.png', mediaType: 'image/png' },
              { type: 'media', data: 'data:image/webp;base64,UklGRg==', mediaType: 'image/webp' },
              { type: 'media', data: '/9j/4AAQ', mediaType: 'image/jpeg' },
            ],
          },
        }),
      );

      const images = within(screen.getByTestId('tool-result-media')).getAllByRole<HTMLImageElement>('img');
      expect(images.map(image => ({ src: image.src, alt: image.alt }))).toEqual([
        { src: 'https://example.com/generated.png', alt: 'generated.png' },
        { src: 'data:image/webp;base64,UklGRg==', alt: 'Image' },
        { src: 'data:image/jpeg;base64,/9j/4AAQ', alt: 'Image' },
      ]);
    });
  });

  describe('when tool model output contains only non-image media', () => {
    it('does not add a generated-media section', () => {
      renderToolCard(
        baseProps({
          modelOutput: {
            type: 'content',
            value: [{ type: 'media', data: 'audio-data', mediaType: 'audio/mpeg' }],
          },
        }),
      );

      expect(screen.queryByTestId('tool-result-media')).toBeNull();
    });
  });

  describe('when tool model output is not content', () => {
    it('does not add a generated-media section', () => {
      renderToolCard(
        baseProps({
          modelOutput: {
            type: 'json',
            value: [{ type: 'media', data: 'image-data', mediaType: 'image/png' }],
          },
        }),
      );

      expect(screen.queryByTestId('tool-result-media')).toBeNull();
    });
  });

  describe('when tool model output is malformed', () => {
    it('does not add a generated-media section for an invalid content collection', () => {
      renderToolCard(baseProps({ modelOutput: { type: 'content', value: 'not-an-array' } }));

      expect(screen.queryByTestId('tool-result-media')).toBeNull();
    });

    it('does not add a generated-media section for invalid content parts', () => {
      const emptyPart: unknown = JSON.parse('null');

      renderToolCard(
        baseProps({
          modelOutput: {
            type: 'content',
            value: [
              emptyPart,
              undefined,
              { type: 'text', data: 'image-data', mediaType: 'image/png' },
              { type: 'media', data: 42, mediaType: 'image/png' },
              { type: 'media', data: 'image-data', mediaType: 42 },
            ],
          },
        }),
      );

      expect(screen.queryByTestId('tool-result-media')).toBeNull();
    });

    it('does not add a generated-media section for a missing model output', () => {
      renderToolCard(baseProps({ modelOutput: undefined }));

      expect(screen.queryByTestId('tool-result-media')).toBeNull();
    });
  });

  describe('when an aliased submit_plan tool has completed', () => {
    it('routes the intrinsic tool result to the submitted plan card', () => {
      renderToolCard(
        baseProps({
          toolName: 'userDefinedAlias',
          output: {
            toolId: 'submit_plan',
            content: 'Plan approved.',
            submittedPlan: {
              title: 'Aliased plan',
              path: '.mastracode/plans/aliased.md',
              plan: '## Implementation\n\nRender the aliased plan.',
            },
          },
        }),
      );

      expect(screen.getByRole('group', { name: 'Submitted plan' })).toBeTruthy();
      expect(screen.getByRole('heading', { name: 'Aliased plan' })).toBeTruthy();
    });
  });

  describe('when an aliased submit_plan tool is suspended', () => {
    it('routes the intrinsic tool payload to the approval card', async () => {
      const path = '.mastracode/plans/aliased.md';
      server.use(
        http.get(`${BASE_URL}/api/agents/:agentId/plans/file`, ({ request }) => {
          if (new URL(request.url).searchParams.get('path') !== path) {
            return HttpResponse.json({ message: 'Plan not found' }, { status: 404 });
          }
          return HttpResponse.json({ path, content: '# Aliased plan\n\nRender it.' });
        }),
      );

      renderToolCard(
        baseProps({
          toolName: 'userDefinedAlias',
          toolCallId: 'aliased-call',
          output: undefined,
          metadata: {
            mode: 'stream',
            suspendedTools: {
              userDefinedAlias: { suspendPayload: { toolId: 'submit_plan', path } },
            },
          },
        }),
      );

      expect(await screen.findByRole('group', { name: 'Plan approval' })).toBeTruthy();
      expect(await screen.findByRole('heading', { name: 'Aliased plan' })).toBeTruthy();
    });
  });

  it('renders an observation marker for OM observation tool', () => {
    renderToolCard(
      baseProps({
        toolName: 'mastra-memory-om-observation',
        input: { cycleId: 'cycle-1' },
        output: undefined,
      }),
    );
    expect(document.querySelector('[data-om-badge="cycle-1"]')).toBeTruthy();
  });

  it('uses streaming OM output data for completed observation markers even when metadata has stale start data', () => {
    renderToolCard(
      baseProps({
        toolName: 'mastra-memory-om-observation',
        input: { cycleId: 'cycle-stream', _state: 'loading', operationType: 'observation' },
        output: {
          status: 'complete',
          omData: {
            cycleId: 'cycle-stream',
            _state: 'complete',
            operationType: 'observation',
            extractedValues: { workingMemory: { name: 'Tyler' } },
          },
        },
        metadata: {
          mode: 'stream',
          omData: { cycleId: 'cycle-stream', _state: 'loading', operationType: 'observation' },
        },
      }),
    );

    expect(screen.getByRole('button', { name: /observed/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /extractions.*1 extracted/i })).toBeTruthy();
  });

  it('routes workflow-* tools to the workflow badge', async () => {
    server.use(
      http.get(`${BASE_URL}/api/workflows/myFlow`, () =>
        HttpResponse.json({ name: 'My Flow', steps: {}, allSteps: {}, stepGraph: [] }),
      ),
    );
    renderToolCard(
      baseProps({
        toolName: 'workflow-myFlow',
        output: { runId: 'run-1', status: 'success' },
      }),
    );
    await waitFor(() => expect(screen.getByTestId('workflow-badge')).toBeTruthy());
  });

  it('routes list_files to the file tree badge', () => {
    renderToolCard(
      baseProps({
        toolName: WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES,
        input: { path: '.' },
        output: { tree: [] },
      }),
    );
    expect(screen.getByTestId('file-tree-badge')).toBeTruthy();
  });

  it('routes sandbox execute_command to the sandbox execution badge', () => {
    renderToolCard(
      baseProps({
        toolName: WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
        input: { command: 'ls' },
        output: { stdout: 'a\nb' },
      }),
    );
    expect(screen.getByTestId('sandbox-execution-badge')).toBeTruthy();
  });

  describe('when a command exits non-zero after printing output', () => {
    it('reads as failed, says how it exited, and shows the error only its result carries', () => {
      renderToolCard(
        baseProps({
          toolName: WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
          input: { command: 'pnpm build' },
          output: 'building\n\nError: sandbox connection lost\nExit code: -1',
          dataParts: [
            {
              type: 'data',
              name: 'sandbox-stdout',
              data: { output: 'building\n', timestamp: Date.now(), toolCallId: 'call-1' },
            },
            { type: 'data', name: 'sandbox-exit', data: { exitCode: -1, success: false, toolCallId: 'call-1' } },
          ],
        }),
      );
      const line = screen.getByTestId('sandbox-execution-badge');

      expect(within(line).getByRole('img', { name: 'Failed' })).toBeTruthy();
      expect(within(line).getByText('exit -1')).toBeTruthy();
      fireEvent.click(within(line).getByRole('button', { name: /Run/ }));
      expect(within(line).getByText(/Error: sandbox connection lost/)).toBeTruthy();
    });
  });

  describe('when the sandbox could not run a command after it printed output', () => {
    it('says it errored and shows the whole error, even one with blank lines in it', () => {
      const error = 'Request failed with status 502\n\n<html>Bad Gateway</html>';
      renderToolCard(
        baseProps({
          toolName: WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
          input: { command: 'pnpm build' },
          output: `building\n\nError: ${error}\nExit code: -1`,
          dataParts: [
            {
              type: 'data',
              name: 'sandbox-stdout',
              data: { output: 'building\n', timestamp: Date.now(), toolCallId: 'call-1' },
            },
            { type: 'data', name: 'sandbox-exit', data: { exitCode: -1, success: false, error, toolCallId: 'call-1' } },
          ],
        }),
      );
      const line = screen.getByTestId('sandbox-execution-badge');

      expect(within(line).getByRole('img', { name: 'Failed' })).toBeTruthy();
      expect(within(line).getByText('error')).toBeTruthy();
      expect(within(line).queryByText('exit -1')).toBeNull();
      fireEvent.click(within(line).getByRole('button', { name: /Run/ }));
      expect(within(line).getByText(/Error: Request failed with status 502/)).toBeTruthy();
    });
  });

  it('routes code-mode calls to the code mode badge', () => {
    renderToolCard(
      baseProps({
        toolName: 'execute_typescript',
        input: { code: 'return 1;' },
        output: { success: true, result: 1 },
      }),
    );
    expect(screen.getByText('execute_typescript')).toBeTruthy();
  });

  it('renders a generic tool badge as a fallback', () => {
    renderToolCard(baseProps({ toolName: 'searchDocs' }));
    expect(screen.getByText('SearchDocs')).toBeTruthy();
  });

  it('treats background-task string results as a generic tool badge', () => {
    renderToolCard(
      baseProps({
        toolName: 'startJob',
        output: 'Background task started with id abc',
      }),
    );
    expect(screen.getByText('StartJob')).toBeTruthy();
  });

  it('shimmers an unsettled call while the run is live, and marks a failed one', () => {
    const running = { isRunning: true, cancelRun: () => {}, canSendWhileStreaming: false };
    const { rerender } = render(
      <ChatRunningContext.Provider value={running}>
        <ToolCard {...baseProps({ toolName: 'searchDocs', state: 'input-available' })} />
      </ChatRunningContext.Provider>,
      { wrapper: Providers },
    );
    expect(screen.getByTestId('tool-badge').getAttribute('data-status')).toBe('running');

    rerender(
      <ChatRunningContext.Provider value={running}>
        <ToolCard {...baseProps({ toolName: 'searchDocs', state: 'output-error' })} />
      </ChatRunningContext.Provider>,
    );
    expect(screen.getByTestId('tool-badge').getAttribute('data-status')).toBe('error');
  });

  describe('when a streamed delegation transitions to failure', () => {
    it('shows the renderer error in the expanded real badge', () => {
      const part = {
        type: 'dynamic-tool',
        toolName: 'agent-head',
        toolCallId: 'failed-delegation',
        state: 'input-available',
        input: { prompt: 'Enrich Acme' },
      };
      const { rerender } = render(<ToolPartCard part={part} />, { wrapper: Providers });
      expect(screen.queryByRole('img', { name: 'Failed' })).toBeNull();
      rerender(<ToolPartCard part={{ ...part, state: 'output-error', errorText: 'Provider rejected the request' }} />);
      expect(screen.getByRole('img', { name: 'Failed' })).not.toBeNull();
      expect(screen.getByTestId('agent-badge').querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByTestId('agent-error').textContent).toBe('Provider rejected the request');
    });
  });

  describe('when the user collapses a running delegation before it fails', () => {
    it('keeps the manual collapse choice while exposing the failure indicator', () => {
      const part = {
        type: 'dynamic-tool',
        toolName: 'agent-head',
        toolCallId: 'failed-delegation',
        state: 'input-available',
        input: {},
        output: { childMessages: [{ type: 'text', content: 'Looking it up.' }] },
      };
      const { rerender } = render(<ToolPartCard part={part} />, { wrapper: Providers });
      fireEvent.click(screen.getByRole('button', { name: 'head' }));
      rerender(<ToolPartCard part={{ ...part, state: 'output-error', errorText: 'Provider failed' }} />);
      expect(screen.getByRole('img', { name: 'Failed' })).not.toBeNull();
      const button = screen.getByRole('button', { name: /head/ });
      expect(button.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(button);
      expect(screen.getByTestId('agent-error').textContent).toBe('Provider failed');
    });
  });

  describe('when a failed delegation includes partial child output', () => {
    it('shows the partial output alongside the failure', () => {
      renderToolCard(
        baseProps({
          toolName: 'agent-head',
          state: 'output-error',
          errorText: 'Provider failed',
          output: { childMessages: [{ type: 'text', content: 'Partial enrichment' }] },
        }),
      );
      expect(screen.getByText('Partial enrichment')).not.toBeNull();
      expect(screen.getByTestId('agent-error').textContent).toBe('Provider failed');
    });
  });

  describe('when a failed delegation is loaded from memory', () => {
    it('retrieves the saved child transcript alongside the failure', async () => {
      const requests: string[] = [];
      server.use(
        http.get(`${BASE_URL}/api/memory/threads/:threadId/messages`, ({ params, request }) => {
          requests.push(`${params.threadId}:${new URL(request.url).searchParams.get('agentId')}`);
          return HttpResponse.json(params.threadId === 'parent-thread' ? failedParentMessages : partialChildMessages);
        }),
      );
      const first = render(<ReloadedDelegation />, { wrapper: Providers });
      expect(await screen.findByText('Partial enrichment recovered from memory')).not.toBeNull();
      first.unmount();
      requests.length = 0;
      render(<ReloadedDelegation />, { wrapper: Providers });
      expect(await screen.findByText('Partial enrichment recovered from memory')).not.toBeNull();
      expect(requests).toEqual(['parent-thread:sup', 'child-thread:head']);
      expect(screen.getByRole('img', { name: 'Failed' })).not.toBeNull();
      expect(screen.getByTestId('agent-error').textContent).toBe('[Agent:sup] - Failed agent tool execution for head');
    });
  });

  describe('when a failed delegation resumes into another stored assistant message', () => {
    it('restores the ordered child transcript and failure after remounting', async () => {
      server.use(
        http.get(`${BASE_URL}/api/memory/threads/:threadId/messages`, ({ params }) =>
          HttpResponse.json(params.threadId === 'parent-thread' ? failedParentMessages : resumedChildMessages),
        ),
      );
      const first = render(<ReloadedDelegation />, { wrapper: Providers });
      expect(await screen.findByText('RESUMED PARTIAL: approved lookup completed.')).not.toBeNull();
      first.unmount();
      render(<ReloadedDelegation />, { wrapper: Providers });
      const resumedText = await screen.findByText('RESUMED PARTIAL: approved lookup completed.');
      const repeatedText = screen.getAllByText('Checking the lookup');
      expect(repeatedText).toHaveLength(2);
      const lookup = screen.getByRole('button', { name: /approvedLookup/i });
      expect(repeatedText[0].compareDocumentPosition(lookup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(lookup.compareDocumentPosition(repeatedText[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(repeatedText[1].compareDocumentPosition(resumedText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText('Resume the approved lookup')).toBeNull();
      expect(screen.getByTestId('agent-error').textContent).toBe('[Agent:sup] - Failed agent tool execution for head');
    });
  });

  describe('when a stored tool invocation contains a delegation error', () => {
    it('passes the error text through the invocation renderer', () => {
      render(
        <ToolPartCard
          part={{
            type: 'tool-invocation',
            toolInvocation: {
              state: 'output-error',
              toolName: 'agent-head',
              toolCallId: 'failed-delegation',
              args: {},
              errorText: 'Provider rejected the request',
            },
          }}
        />,
        { wrapper: Providers },
      );
      expect(screen.getByTestId('agent-error').textContent).toBe('Provider rejected the request');
    });
  });

  describe('when a completed delegation still requires approval', () => {
    it('keeps the badge expanded with the approval controls visible', () => {
      render(
        <AgentBadge
          renderToolCard={renderLiveToolCard}
          agentId="head"
          messages={[]}
          toolCallId="approval-call"
          toolName="agent-head"
          isNetwork={false}
          toolApprovalMetadata={{ toolCallId: 'approval-call', toolName: 'agent-head', args: {} }}
          isComplete
        />,
        { wrapper: Providers },
      );
      expect(screen.getByText('head')).not.toBeNull();
      expect(screen.queryByRole('button', { expanded: true })).toBeNull();
      expect(screen.queryByRole('button', { expanded: false })).toBeNull();
      expect(screen.getByRole('status').textContent).toBe('Approval required');
      expect(screen.getByRole('button', { name: 'Approve agent-head' })).not.toBeNull();
    });
  });

  describe('when a delegation has not produced anything yet', () => {
    it('offers nothing to open, then opens on the first child message', () => {
      const props = {
        agentId: 'head',
        toolCallId: 'waiting-call',
        toolName: 'agent-head',
        isNetwork: false,
        toolApprovalMetadata: undefined,
      };
      const { rerender } = render(<AgentBadge renderToolCard={renderLiveToolCard} {...props} messages={[]} />, {
        wrapper: Providers,
      });
      expect(screen.getByText('head')).not.toBeNull();
      expect(screen.queryByRole('button', { name: 'head' })).toBeNull();

      rerender(
        <AgentBadge
          renderToolCard={renderLiveToolCard}
          {...props}
          messages={[{ type: 'text', content: 'Checking the forecast.' }]}
        />,
      );
      expect(screen.getByRole('button', { name: 'head' }).getAttribute('aria-expanded')).toBe('true');
    });
  });

  describe('when a sub-agent answers with a table', () => {
    it('draws the table', () => {
      renderInRunningChat(
        delegation({ childMessages: [{ type: 'text', content: '| Order | Amount |\n| - | - |\n| ord_8812 | $42 |' }] }),
      );

      expect(screen.getByRole('cell', { name: 'ord_8812' })).toBeTruthy();
    });
  });

  describe('when a sub-agent is still writing its answer', () => {
    it('never shows the marker of a bold word it has not finished', () => {
      renderInRunningChat(delegation({ childMessages: [{ type: 'text', content: 'Refunded **ord_88' }] }));

      expect(agentBody()).toContain('Refunded ord_88');
    });
  });

  // An unclosed marker the sub-agent will not come back to is its own text, not one on its way.
  describe('when a sub-agent has stopped writing', () => {
    const halfWritten: AgentMessage[] = [{ type: 'text', content: 'Refunded **ord_88' }];
    const parked = { toolCallId: 'call-1', toolName: 'agent-head', args: {} };

    it.each<[string, Partial<ToolCardProps>]>([
      ['the call returned', { state: 'result' }],
      ['the call failed', { state: 'output-error', errorText: 'Provider failed' }],
      [
        'the call waits for an approval',
        { metadata: { mode: 'stream', requireApprovalMetadata: { 'call-1': parked } } },
      ],
      [
        'the call waits for an answer',
        {
          metadata: {
            mode: 'stream',
            suspendedTools: { 'agent-head': { ...parked, suspendPayload: { question: 'Refund both?' } } },
          },
        },
      ],
      [
        'the sub-agent moved on to a tool',
        {
          output: {
            childMessages: [...halfWritten, { type: 'tool', toolName: 'refund', toolCallId: 'child-1', args: {} }],
          },
        },
      ],
    ])('leaves its text as written when %s', (_, call) => {
      renderInRunningChat({ ...delegation({ childMessages: halfWritten }), ...call });

      expect(agentBody()).toContain('Refunded **ord_88');
    });

    it('leaves its text as written when the chat no longer runs', () => {
      renderToolCard(delegation({ childMessages: halfWritten }));

      expect(agentBody()).toContain('Refunded **ord_88');
    });
  });

  describe('when a completed delegation is still revealing child messages', () => {
    it('stays expanded until the child messages finish', () => {
      const props = {
        agentId: 'head',
        messages: [{ type: 'text' as const, content: 'Checking the forecast.' }],
        toolCallId: 'streaming-call',
        toolName: 'agent-head',
        isNetwork: false,
        toolApprovalMetadata: undefined,
        isComplete: true,
      };
      const { rerender } = render(
        <AgentBadge renderToolCard={renderLiveToolCard} {...props} keepOpenForStreamingChildMessages />,
        { wrapper: Providers },
      );
      expect(screen.getByRole('button', { name: 'head' }).getAttribute('aria-expanded')).toBe('true');
      rerender(<AgentBadge renderToolCard={renderLiveToolCard} {...props} keepOpenForStreamingChildMessages={false} />);
      expect(screen.getByRole('button', { name: 'head' }).getAttribute('aria-expanded')).toBe('false');
    });
  });

  describe('when a child tool returns a falsy output', () => {
    it.each([false, 0, '', null])('treats %j as complete instead of asking for approval again', toolOutput => {
      render(
        <AgentBadge
          renderToolCard={renderLiveToolCard}
          agentId="head"
          messages={[{ type: 'tool', toolName: 'search', toolCallId: 'child-call', toolOutput }]}
          toolCallId="approval-call"
          toolName="agent-head"
          isNetwork={false}
          toolApprovalMetadata={{ toolCallId: 'approval-call', toolName: 'agent-head', args: {} }}
          isComplete
        />,
        { wrapper: Providers },
      );
      expect(screen.getByRole('button', { name: 'head' }).getAttribute('aria-expanded')).toBe('true');
      expect(screen.queryByRole('button', { name: 'Approve agent-head' })).toBeNull();
    });
  });

  describe('when a delegation completes successfully', () => {
    it('does not show an error slot even if stale error text is supplied', () => {
      render(
        <AgentBadge
          renderToolCard={renderLiveToolCard}
          agentId="head"
          messages={[{ type: 'text', content: 'Done.' }]}
          toolCallId="successful-delegation"
          toolName="agent-head"
          isNetwork={false}
          toolApprovalMetadata={undefined}
          isComplete
          errorText="stale error"
        />,
        { wrapper: Providers },
      );
      fireEvent.click(screen.getByRole('button', { name: 'head' }));
      expect(screen.queryByTestId('agent-error')).toBeNull();
      expect(screen.queryByRole('img', { name: 'Failed' })).toBeNull();
    });
  });

  describe('when a failed delegation has no error text', () => {
    it('shows the failure indicator without an empty error slot', () => {
      renderToolCard(baseProps({ toolName: 'agent-head', output: undefined, state: 'output-error' }));
      expect(screen.getByRole('img', { name: 'Failed' })).not.toBeNull();
      expect(screen.queryByTestId('agent-error')).toBeNull();
    });
  });

  describe('when a completed delegation is marked failed', () => {
    it('reopens the collapsed badge and displays the error', () => {
      const props = {
        agentId: 'head',
        messages: [{ type: 'text' as const, content: 'Looking it up.' }],
        toolCallId: 'failed-delegation',
        toolName: 'agent-head',
        isNetwork: false,
        toolApprovalMetadata: undefined,
        isComplete: true,
      };
      const { rerender } = render(<AgentBadge renderToolCard={renderLiveToolCard} {...props} />, {
        wrapper: Providers,
      });
      expect(screen.getByTestId('agent-badge').querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
      rerender(
        <AgentBadge
          renderToolCard={renderLiveToolCard}
          {...props}
          status="error"
          errorText="Provider rejected the request"
        />,
      );
      expect(screen.getByRole('img', { name: 'Failed' })).not.toBeNull();
      expect(screen.getByTestId('agent-badge').querySelector('button')?.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByTestId('agent-error').textContent).toBe('Provider rejected the request');
    });
  });

  describe('when a delegation fails with error text', () => {
    it('surfaces the failure on the agent badge', () => {
      const errorText = 'Failed agent tool execution for head: Incorrect API key provided';
      renderToolCard(
        baseProps({
          toolName: 'agent-head',
          output: undefined,
          state: 'output-error',
          errorText,
        }),
      );
      const badge = screen.getByTestId('agent-badge');
      expect(badge.getAttribute('data-status')).toBe('error');
      expect(screen.getByTestId('agent-error').textContent).toContain(errorText);
    });
  });

  describe('when a generic tool fails with error text', () => {
    it('displays the failure and error text', () => {
      renderToolCard(
        baseProps({ toolName: 'searchDocs', output: undefined, state: 'output-error', errorText: 'boom' }),
      );
      const badge = screen.getByTestId('tool-badge');
      expect(badge.getAttribute('data-status')).toBe('error');
      fireEvent.click(within(badge).getByRole('button'));
      expect(screen.getByTestId('tool-result').textContent).toContain('boom');
    });
  });

  it('keeps an unsettled call from a finished run quiet', () => {
    renderToolCard(baseProps({ toolName: 'searchDocs', state: 'input-available' }));
    expect(screen.getByTestId('tool-badge').getAttribute('data-status')).toBe('idle');
  });

  it('surfaces the agent suspend payload when suspendedTools is keyed by toolCallId', () => {
    renderToolCard(
      baseProps({
        toolName: 'agent-billingAgent',
        toolCallId: 'call-abc',
        output: { text: 'pending approval' },
        metadata: {
          mode: 'stream',
          // New core format: suspendedTools keyed by toolCallId.
          suspendedTools: {
            'call-abc': { suspendPayload: 'approve refund ord_2001?' },
          },
        },
      }),
    );

    // Agent badge starts collapsed; expand it to reveal the suspend payload.
    fireEvent.click(screen.getByRole('button', { name: /billingAgent/ }));
    expect(screen.getByText('Agent suspend payload')).toBeTruthy();
    expect(screen.getByText('approve refund ord_2001?')).toBeTruthy();
  });

  it('surfaces the agent suspend payload when suspendedTools is keyed by toolName (back-compat)', () => {
    renderToolCard(
      baseProps({
        toolName: 'agent-billingAgent',
        toolCallId: 'call-abc',
        output: { text: 'pending approval' },
        metadata: {
          mode: 'stream',
          // Legacy core format: suspendedTools keyed by toolName.
          suspendedTools: {
            'agent-billingAgent': { suspendPayload: 'approve refund ord_2001?' },
          },
        },
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: /billingAgent/ }));
    expect(screen.getByText('Agent suspend payload')).toBeTruthy();
    expect(screen.getByText('approve refund ord_2001?')).toBeTruthy();
  });

  it('resolves distinct suspend payloads for parallel delegations to the same sub-agent', () => {
    // Two delegations share the same toolName but have distinct toolCallIds.
    // The toolCallId-keyed lookup must surface each call's own payload.
    const sharedMetadata = {
      mode: 'stream' as const,
      suspendedTools: {
        'call-A': { suspendPayload: 'approve refund ord_2001?' },
        'call-B': { suspendPayload: 'approve refund ord_2003?' },
      },
    };

    const { unmount } = renderToolCard(
      baseProps({
        toolName: 'agent-billingAgent',
        toolCallId: 'call-A',
        output: { text: 'pending' },
        metadata: sharedMetadata,
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: /billingAgent/ }));
    expect(screen.getByText('approve refund ord_2001?')).toBeTruthy();
    expect(screen.queryByText('approve refund ord_2003?')).toBeNull();
    unmount();

    renderToolCard(
      baseProps({
        toolName: 'agent-billingAgent',
        toolCallId: 'call-B',
        output: { text: 'pending' },
        metadata: sharedMetadata,
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: /billingAgent/ }));
    expect(screen.getByText('approve refund ord_2003?')).toBeTruthy();
    expect(screen.queryByText('approve refund ord_2001?')).toBeNull();
  });

  it('pushes a streaming workflow output into WorkflowRunContext for the live graph', async () => {
    server.use(
      http.get(`${BASE_URL}/api/workflows/liveFlow`, () =>
        HttpResponse.json({ name: 'Live Flow', steps: {}, allSteps: {}, stepGraph: [] }),
      ),
    );
    const streamed = { runId: 'run-live', status: 'running', steps: {} };
    let received: unknown;

    // ToolCardInner consumes the ambient WorkflowRunProvider (instead of creating
    // its own) so the probe in the same provider can observe the streamed result
    // that useWorkflowStream(output) pushes in — this is the live-graph wiring.
    render(
      <Providers>
        <WorkflowRunProvider workflowId="" withoutTimeTravel>
          <WorkflowResultProbe onResult={r => (received = r)} />
          <ToolCardInner
            {...baseProps({
              toolName: 'workflow-liveFlow',
              output: streamed,
              metadata: { mode: 'stream' },
            })}
          />
        </WorkflowRunProvider>
      </Providers>,
    );

    await waitFor(() => expect(received).toEqual(streamed));
  });
});
