import type { MastraDBMessage, MastraMessagePart } from '@mastra/core/agent-controller';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { RouterSessionHost } from '../../context/RouterSessionHost';
import { describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../../../e2e/ui/render';
import {
  initialTranscript,
  transcriptReducer,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/services/transcript';
import type {
  TimelineEntry,
  ToolCall,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/services/transcript';
import { TranscriptEntries } from '@mastra/playground-ui/domains/factory/session/thread/chat/components/Transcript';

const CREATED_AT = new Date('2026-07-15T10:00:00.000Z');
const PART_AT = new Date('2026-07-15T10:03:42.000Z');
const ROW_HEIGHT = 40;

function panelOf(element: Element): HTMLElement {
  const viewport = element.closest<HTMLElement>('[data-id$="-viewport"]');
  if (!viewport) throw new Error('Not inside a scrolling panel');
  return viewport;
}

function rect(top: number, height: number): DOMRect {
  return { x: 0, y: top, width: 600, height, top, bottom: top + height, left: 0, right: 600, toJSON: () => ({}) };
}

/** Lays panel rows out in a column, one row height each, moved up by how far their panel is scrolled. */
function layOutPanels(): () => void {
  const scrolled = new WeakMap<Element, number>();
  const rowsIn = (element: Element) =>
    Array.from(element.querySelectorAll('[aria-label^="Tool: "]'), tool => tool.parentElement);
  const isViewport = (element: Element) => element.matches('[data-id$="-viewport"]');
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return scrolled.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      const end = Math.max(0, this.scrollHeight - this.clientHeight);
      scrolled.set(this, Math.min(Math.max(0, value), end));
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return isViewport(this) ? rowsIn(this).length * ROW_HEIGHT : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return isViewport(this) ? 2 * ROW_HEIGHT : 0;
    },
  });
  const measure = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      if (isViewport(this)) return rect(0, 2 * ROW_HEIGHT);
      const viewport = this.closest<HTMLElement>('[data-id$="-viewport"]');
      const index = viewport ? rowsIn(viewport).indexOf(this) : -1;
      if (!viewport || index < 0) return rect(0, 0);
      return rect(index * ROW_HEIGHT - viewport.scrollTop, ROW_HEIGHT);
    });
  return () => {
    measure.mockRestore();
    for (const property of ['scrollTop', 'scrollHeight', 'clientHeight']) {
      Reflect.deleteProperty(HTMLElement.prototype, property);
    }
  };
}

function assistantMessage(
  id: string,
  parts: MastraDBMessage['content']['parts'],
  runtimeTools?: Record<string, ToolCall>,
  streaming?: boolean,
): TimelineEntry {
  return {
    kind: 'message',
    id,
    message: { id, role: 'assistant', createdAt: CREATED_AT, content: { format: 2, parts } },
    runtimeTools,
    streaming,
  };
}

function environmentSignal(workingDirectory: string, id = 'environment'): TimelineEntry {
  return {
    kind: 'message',
    id,
    message: {
      id,
      role: 'signal',
      createdAt: CREATED_AT,
      content: {
        format: 2,
        parts: [
          { type: 'text', text: `Factory environment: 1 repository at ${workingDirectory}, your working directory.` },
        ],
        metadata: {
          signal: {
            id: 'environment',
            type: 'state',
            tagName: 'factory-environment',
            attributes: { workingDirectory, repositories: 1 },
          },
        },
      },
    },
  };
}

function userMessage(id: string, text: string): TimelineEntry {
  return {
    kind: 'message',
    id,
    message: { id, role: 'user', createdAt: CREATED_AT, content: { format: 2, parts: [{ type: 'text', text }] } },
  };
}

// Core writes `isError` onto persisted result invocations (session-run-engine)
// without it being part of the declared invocation type.
type ToolInvocationFixture = Extract<MastraMessagePart, { type: 'tool-invocation' }>['toolInvocation'] & {
  isError?: boolean;
};

function doneTool(
  toolCallId: string,
  toolName: string,
  args: unknown = { path: 'src/index.ts' },
): MastraDBMessage['content']['parts'][number] {
  return { type: 'tool-invocation', toolInvocation: { state: 'result', toolCallId, toolName, args, result: 'ok' } };
}

function runningTool(toolCallId: string, toolName: string, args: unknown): MastraDBMessage['content']['parts'][number] {
  return { type: 'tool-invocation', toolInvocation: { state: 'call', toolCallId, toolName, args } };
}

function entriesView(entries: TimelineEntry[], running = false) {
  // The plan card resolves its workspace from the route, so entries render under a router like in the app.
  return (
    <MemoryRouter>
      <RouterSessionHost>
        <TranscriptEntries entries={entries} running={running} onApprove={() => {}} onRespond={() => {}} />
      </RouterSessionHost>
    </MemoryRouter>
  );
}

function renderEntries(entries: TimelineEntry[], running = false) {
  return renderWithProviders(entriesView(entries, running));
}

function stretchLines(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-slot="activity-stretch"]'));
}

async function expand(line: HTMLElement) {
  await userEvent.click(within(line).getAllByRole('button')[0]);
}

describe('TranscriptEntries tool rows', () => {
  it('folds a reloaded turn, one step per call, into one line that counts what failed or never finished', async () => {
    renderEntries([
      assistantMessage('msg-1', [doneTool('call-1', 'view')]),
      assistantMessage('msg-2', [runningTool('call-2', 'execute_command', {})]),
      assistantMessage('msg-3', [
        {
          type: 'tool-invocation',
          toolInvocation: {
            state: 'output-error',
            toolCallId: 'call-3',
            toolName: 'write_file',
            args: {},
            errorText: 'boom',
          },
        },
      ]),
    ]);

    const line = screen.getByRole('group', { name: 'Read a file, ran a command, wrote a file' });
    expect(within(line).getByRole('img', { name: 'Failed' })).toBeInTheDocument();
    expect(within(line).getByText('1 failed and 1 incomplete')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Tool: view' })).not.toBeInTheDocument();

    await expand(line);
    // Success is the quiet default: no check mark / "Done" indicator anywhere.
    expect(screen.queryByLabelText('Done')).not.toBeInTheDocument();
    const doneRow = screen.getByRole('group', { name: 'Tool: view' });
    expect(within(doneRow).queryByRole('img')).not.toBeInTheDocument();
    expect(doneRow).toHaveAttribute('aria-busy', 'false');
    // Running carries no icon at all — the shimmering label is the cue.
    const runningRow = screen.getByRole('group', { name: 'Tool: execute_command' });
    expect(runningRow).toHaveAttribute('aria-busy', 'true');
    expect(within(runningRow).queryByRole('img')).not.toBeInTheDocument();
    const failedRow = screen.getByRole('group', { name: 'Tool: write_file' });
    expect(within(failedRow).getByRole('img', { name: 'Failed' })).toBeInTheDocument();
  });

  it('keeps a live stretch on screen when it opens with a thought that has no text yet, reading its running call', () => {
    renderEntries(
      [
        assistantMessage(
          'msg-1',
          [
            { type: 'reasoning', reasoning: '', details: [] },
            doneTool('call-1', 'view', { path: 'a.ts' }),
            runningTool('call-2', 'execute_command', { command: 'pnpm test' }),
          ],
          undefined,
          true,
        ),
      ],
      true,
    );

    expect(screen.getByRole('group', { name: 'Running pnpm test' })).toBeInTheDocument();
  });

  it('keeps the run thinking on screen while its reply has opened a thought with no text yet', () => {
    renderEntries(
      [
        userMessage('user-1', 'again please'),
        assistantMessage('msg-1', [{ type: 'reasoning', reasoning: '', details: [] }], undefined, true),
      ],
      true,
    );

    expect(screen.getByRole('group', { name: 'Thinking' })).toBeInTheDocument();
  });

  it('names a single call in the past tense with its salient argument, not the raw tool name', () => {
    renderEntries([assistantMessage('msg-1', [doneTool('call-1', 'execute_command', { command: 'pnpm build' })])]);

    const line = screen.getByRole('group', { name: 'Ran pnpm build' });
    expect(within(line).getByText('Ran')).toBeInTheDocument();
    expect(within(line).getByText('pnpm build')).toBeInTheDocument();
    expect(within(line).queryByText('execute_command')).not.toBeInTheDocument();
  });

  it('reads a path inside the working directory the environment gave the agent relative to it', () => {
    renderEntries([
      environmentSignal('/sandboxes/7b45/mastra'),
      assistantMessage('msg-1', [
        doneTool('call-1', 'view', { path: '/sandboxes/7b45/mastra/packages/core/package.json' }),
      ]),
    ]);

    expect(screen.getByText('packages/core/package.json')).toBeInTheDocument();
    expect(screen.queryByText('/sandboxes/7b45/mastra/packages/core/package.json')).not.toBeInTheDocument();
  });

  it('reads each turn relative to the working directory it had, after an environment edit moves it', () => {
    renderEntries([
      environmentSignal('/sandboxes/7b45/mastra', 'environment-1'),
      assistantMessage('msg-1', [
        doneTool('call-1', 'view', { path: '/sandboxes/7b45/mastra/packages/core/package.json' }),
      ]),
      userMessage('user-2', 'now the docs repo too'),
      environmentSignal('/sandboxes/7b45', 'environment-2'),
      assistantMessage('msg-2', [doneTool('call-2', 'view', { path: '/sandboxes/7b45/docs/README.md' })]),
    ]);

    expect(screen.getByText('packages/core/package.json')).toBeInTheDocument();
    expect(screen.getByText('docs/README.md')).toBeInTheDocument();
  });

  it("reads a running shell command's description alone, and shows the command when expanded", async () => {
    const command = "cd packages/core && rg -n 'processor' src";
    renderEntries(
      [
        assistantMessage('msg-1', [
          runningTool('call-1', 'execute_command', { description: 'Finding the processor wiring', command }),
        ]),
      ],
      true,
    );

    const line = screen.getByRole('group', { name: 'Finding the processor wiring' });
    expect(line).toHaveAttribute('aria-busy', 'true');
    expect(within(line).queryByText(/rg -n/)).not.toBeInTheDocument();

    await expand(line);
    expect(within(line).getByText(/rg -n 'processor' src/)).toBeInTheDocument();
  });

  it('folds consecutive calls into one line that summarizes what they did', async () => {
    renderEntries([
      assistantMessage('msg-1', [
        doneTool('call-1', 'view'),
        doneTool('call-2', 'search_content'),
        doneTool('call-3', 'view'),
      ]),
    ]);

    const line = screen.getByRole('group', { name: 'Read files, searched code' });
    expect(screen.queryByRole('group', { name: 'Tool: view' })).not.toBeInTheDocument();

    await expand(line);
    expect(screen.getAllByRole('group', { name: 'Tool: view' })).toHaveLength(2);
  });

  it('carries a context signal into the line it announces, ahead of the calls that followed it', async () => {
    renderEntries([
      environmentSignal('/sandboxes/7b45/mastra'),
      assistantMessage('msg-1', [doneTool('call-1', 'view'), doneTool('call-2', 'search_content')]),
    ]);

    const line = screen.getByRole('group', { name: 'Read a file, searched code' });
    expect(screen.queryByRole('group', { name: 'Signal: Factory environment' })).not.toBeInTheDocument();

    await expand(line);
    const signal = within(line).getByRole('group', { name: 'Signal: Factory environment' });
    expect(screen.getAllByRole('group', { name: 'Signal: Factory environment' })).toHaveLength(1);
    expect(
      within(line)
        .getAllByRole('group')
        .map(row => row.getAttribute('aria-label')),
    ).toEqual(['Signal: Factory environment', 'Read a file, searched code']);
  });

  it('opens a stretch onto its thoughts as prose, folding the calls made between two thoughts into a group', async () => {
    renderEntries([
      assistantMessage('step-1', [
        { type: 'reasoning', reasoning: 'The board query caps at 50 items.', details: [] },
        doneTool('call-1', 'view', { path: 'a.ts' }),
      ]),
      assistantMessage('step-2', [
        { type: 'reasoning', reasoning: 'Page by week instead.', details: [] },
        doneTool('call-2', 'view', { path: 'b.ts' }),
        doneTool('call-3', 'search_content', { pattern: 'week' }),
      ]),
    ]);

    const line = screen.getByRole('group', { name: 'Read files, searched code' });
    await expand(line);

    const content = line.textContent ?? '';
    const positions = [
      'The board query caps at 50 items.',
      'a.ts',
      'Page by week instead.',
      'Read a file, searched code',
    ].map(text => content.indexOf(text));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(within(line).queryByText('b.ts')).not.toBeInTheDocument();

    const calls = within(line).getByRole('group', { name: 'Read a file, searched code' });
    await expand(calls);
    expect(within(calls).getByText('b.ts')).toBeInTheDocument();
    expect(within(calls).getByRole('group', { name: 'Tool: search_content' })).toBeInTheDocument();
  });

  it('says how long a settled stretch took, from its first thought to the reply that ended it', () => {
    const startedAt = Date.UTC(2026, 9, 28, 9, 44, 44);
    renderEntries([
      assistantMessage('step-1', [
        { type: 'reasoning', reasoning: 'Check the board.', details: [], createdAt: startedAt },
        doneTool('call-1', 'view', { path: 'a.ts' }),
      ]),
      assistantMessage('step-2', [{ type: 'text', text: 'Here is the summary.', createdAt: startedAt + 72_000 }]),
    ]);

    const line = screen.getByRole('group', { name: 'Read a.ts, 1m 12s' });
    expect(within(line).getByText('1m 12s')).toBeVisible();
  });

  it('keeps calls the reader opened in view, on the row they scrolled to, when a thought joins them', async () => {
    const restoreLayout = layOutPanels();
    try {
      const calls = assistantMessage('step-1', [
        doneTool('call-1', 'view', { path: 'a.ts' }),
        doneTool('call-2', 'view', { path: 'b.ts' }),
        doneTool('call-3', 'view', { path: 'c.ts' }),
      ]);
      const { rerender } = renderEntries([calls]);
      await expand(screen.getByRole('group', { name: 'Read files' }));
      const panel = panelOf(screen.getByText('b.ts'));
      panel.scrollTop = ROW_HEIGHT;
      fireEvent.scroll(panel);

      rerender(
        entriesView([calls, assistantMessage('step-2', [{ type: 'reasoning', reasoning: 'All agree.', details: [] }])]),
      );

      const [line] = stretchLines();
      expect(within(line).getByText('All agree.')).toBeInTheDocument();
      const group = within(line).getByRole('group', { name: 'Read files' });
      expect(panelOf(within(group).getByText('b.ts')).scrollTop).toBe(ROW_HEIGHT);
    } finally {
      restoreLayout();
    }
  });

  it('keeps a live list the reader scrolled up on their row when older history moves it and more calls land', async () => {
    const restoreLayout = layOutPanels();
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const view = (id: string, path: string) => assistantMessage(id, [doneTool(`call-${id}`, 'view', { path })]);
    const command = (id: string, cmd: string) =>
      assistantMessage(id, [runningTool(`call-${id}`, 'execute_command', { command: cmd })]);
    try {
      const steps = [view('b', 'b.ts'), view('c', 'c.ts'), view('d', 'd.ts'), command('e', 'pnpm test')];
      const { rerender } = renderEntries(steps, true);
      await expand(screen.getByRole('group', { name: 'Running pnpm test' }));
      const panel = panelOf(screen.getByText('b.ts'));
      await nextFrame();
      fireEvent.wheel(panel, { deltaY: -ROW_HEIGHT });
      panel.scrollTop = ROW_HEIGHT;
      fireEvent.scroll(panel);

      rerender(entriesView([view('a', 'a.ts'), ...steps], true));
      await nextFrame();
      rerender(entriesView([view('a', 'a.ts'), ...steps, command('f', 'pnpm lint')], true));
      await nextFrame();

      const rowC = screen.getByText('c.ts');
      expect(panelOf(rowC).scrollTop).toBe(2 * ROW_HEIGHT);
    } finally {
      restoreLayout();
    }
  });

  it('keeps calls open when a stretch the reader opened on one call grows into a group', async () => {
    const first = assistantMessage('step-1', [doneTool('call-1', 'view', { path: 'a.ts' })]);
    const second = assistantMessage('step-2', [doneTool('call-2', 'view', { path: 'b.ts' })]);
    const thought = assistantMessage('step-3', [{ type: 'reasoning', reasoning: 'All agree.', details: [] }]);
    const { rerender } = renderEntries([first]);
    await expand(screen.getByRole('group', { name: 'Read a.ts' }));

    rerender(entriesView([first, second]));
    rerender(entriesView([first, second, thought]));

    const group = within(stretchLines()[0]).getByRole('group', { name: 'Read files' });
    expect(within(group).getByText('b.ts')).toBeVisible();
  });

  it('keeps a call the reader opened between two thoughts open when another call joins it', async () => {
    const before = assistantMessage('step-1', [
      { type: 'reasoning', reasoning: 'Check a.', details: [] },
      doneTool('call-1', 'execute_command', { command: 'pnpm lint' }),
    ]);
    const thought = assistantMessage('step-3', [{ type: 'reasoning', reasoning: 'All agree.', details: [] }]);
    const { rerender } = renderEntries([before, thought]);
    await expand(stretchLines()[0]);
    await userEvent.click(within(screen.getByRole('group', { name: 'Tool: execute_command' })).getByRole('button'));

    rerender(
      entriesView([before, assistantMessage('step-2', [doneTool('call-2', 'view', { path: 'b.ts' })]), thought]),
    );

    const row = screen.getByRole('group', { name: 'Tool: execute_command' });
    expect(within(row).getAllByRole('button')[0]).toHaveAttribute('aria-expanded', 'true');
  });

  it('folds a still-arriving run as it plays, so the reply reads as one busy line', async () => {
    renderEntries(
      [
        assistantMessage(
          'msg-1',
          [
            doneTool('call-1', 'view'),
            doneTool('call-2', 'search_content'),
            runningTool('call-3', 'execute_command', { command: 'pnpm test' }),
          ],
          undefined,
          true,
        ),
      ],
      true,
    );

    const line = await screen.findByRole('group', { name: 'Running pnpm test' }, { timeout: 5000 });
    expect(line).toHaveAttribute('aria-busy', 'true');
    expect(stretchLines()).toEqual([line]);
    expect(screen.queryByRole('group', { name: 'Tool: view' })).not.toBeInTheDocument();
  });

  it('reads what the running call is doing on the collapsed line', () => {
    renderEntries(
      [
        assistantMessage('msg-1', [
          doneTool('call-1', 'view'),
          doneTool('call-2', 'view'),
          doneTool('call-3', 'view'),
          runningTool('call-4', 'execute_command', { command: 'pnpm test' }),
        ]),
      ],
      true,
    );

    const line = screen.getByRole('group', { name: 'Running pnpm test' });
    expect(within(line).getByText('pnpm test')).toBeInTheDocument();
    expect(line).toHaveAttribute('aria-busy', 'true');
  });

  it('keeps one line as further calls land, without remounting it', async () => {
    const restored = [doneTool('call-1', 'view'), doneTool('call-2', 'view')];
    const { rerender } = renderEntries([assistantMessage('msg-1', restored)]);
    const line = screen.getByRole('group', { name: 'Read files' });

    rerender(entriesView([assistantMessage('msg-1', [...restored, doneTool('call-3', 'view')])]));

    expect(screen.getByRole('group', { name: 'Read files' })).toBe(line);
    await expand(line);
    await waitFor(() => expect(screen.getAllByRole('group', { name: 'Tool: view' })).toHaveLength(3), {
      timeout: 3000,
    });
  });

  it('draws a live turn and the same turn reloaded as one step per part identically', () => {
    const parts = [
      doneTool('call-a', 'view', { path: 'a.ts' }),
      doneTool('call-b', 'view', { path: 'b.ts' }),
      { type: 'text' as const, text: 'Done' },
      doneTool('call-c', 'execute_command', { command: 'pnpm lint' }),
    ];
    const drawn = () => ({
      lines: stretchLines().map(line => line.getAttribute('aria-label')),
      text: document.body.textContent,
    });

    const live = renderEntries([assistantMessage('msg-1', parts)]);
    const liveDrawn = drawn();
    live.unmount();
    renderEntries(parts.map((part, index) => assistantMessage(`step-${index}`, [part])));

    expect(liveDrawn.lines).toEqual(['Read files', 'Ran pnpm lint']);
    expect(drawn()).toEqual(liveDrawn);
  });

  it('keeps a line and the rows opened in it open when older history moves it into an earlier step', async () => {
    const stepB = assistantMessage('step-b', [doneTool('call-b', 'view', { path: 'b.ts' })]);
    const stepC = assistantMessage('step-c', [doneTool('call-c', 'view', { path: 'c.ts' })]);
    const { rerender } = renderEntries([stepB, stepC]);
    await expand(screen.getByRole('group', { name: 'Read files' }));
    const rowC = () => {
      const row = screen
        .getAllByRole('group', { name: 'Tool: view' })
        .find(group => group.textContent?.includes('c.ts'));
      if (!row) throw new Error('The c.ts row is not drawn');
      return row;
    };
    await userEvent.click(within(rowC()).getByRole('button'));

    rerender(entriesView([assistantMessage('step-a', [doneTool('call-a', 'view', { path: 'a.ts' })]), stepB, stepC]));

    const line = screen.getByRole('group', { name: 'Read files' });
    expect(within(line).getAllByRole('button')[0]).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByRole('group', { name: 'Tool: view' })).toHaveLength(3);
    expect(within(rowC()).getAllByRole('button')[0]).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps the words on screen in place when an ask_user prompt fills its slot above them', () => {
    const askUser = runningTool('call-ask', 'ask_user', { question: 'Which auth flow?' });
    const parts = [
      { type: 'text' as const, text: 'Two flows exist.\n\n' },
      askUser,
      { type: 'text' as const, text: 'Both are supported.' },
    ];
    const { rerender } = renderEntries([assistantMessage('msg-1', parts)]);
    const settledText = screen.getByText('Both are supported.');

    rerender(
      <MemoryRouter>
        <RouterSessionHost>
          <TranscriptEntries
            entries={[
              assistantMessage('msg-1', parts),
              {
                kind: 'suspension',
                id: 'suspension-call-ask',
                toolCallId: 'call-ask',
                toolName: 'ask_user',
                args: {},
                suspendPayload: { question: 'Which auth flow?' },
              },
            ]}
            onApprove={() => {}}
            onRespond={() => {}}
          />
        </RouterSessionHost>
      </MemoryRouter>,
    );

    expect(screen.getByRole('group', { name: 'Which auth flow?' })).toBeInTheDocument();
    expect(screen.getByText('Both are supported.')).toBe(settledText);
  });

  it('splits the work around prose, which stays on screen between the lines', () => {
    renderEntries([
      assistantMessage('msg-1', [
        doneTool('call-1', 'view'),
        doneTool('call-2', 'view'),
        { type: 'text', text: 'Interlude' },
        doneTool('call-3', 'view'),
      ]),
    ]);

    expect(stretchLines().map(line => line.getAttribute('aria-label'))).toEqual(['Read files', 'Read src/index.ts']);
    expect(screen.getByText('Interlude').closest('[data-slot="activity-stretch"]')).toBeNull();
  });

  it.each([
    ['ask_user', 'Which file should I edit?', { question: 'Which file should I edit?' }],
    ['submit_plan', 'Plan approval', { plan: { title: 'Ship the fix', content: 'Step one' } }],
    ['skill', 'Skill: understand-issue', { name: 'understand-issue' }],
  ])('splits the work on %s so its card is never swallowed by a line', (toolName, promptLabel, args) => {
    renderEntries([
      assistantMessage('msg-1', [
        doneTool('call-1', 'view'),
        doneTool('call-2', 'view'),
        doneTool('call-3', toolName, args),
        doneTool('call-4', 'view'),
        doneTool('call-5', 'view'),
      ]),
    ]);

    expect(stretchLines()).toHaveLength(2);
    const card = screen.getByRole('group', { name: promptLabel });
    expect(card.closest('[data-slot="activity-stretch"]')).toBeNull();
  });

  it('reconstructs a resolved submit_plan card from persisted message history after reload', () => {
    const persistedMessage: MastraDBMessage = {
      id: 'msg-plan-resolved',
      role: 'assistant',
      createdAt: CREATED_AT,
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'plan-call-1',
              toolName: 'submit_plan',
              args: { path: '.artifacts/plans/reloaded.md' },
              result: {
                toolId: 'submit_plan',
                content: 'Plan rejected with feedback.',
                submittedPlan: {
                  title: 'Reloaded plan',
                  path: '.artifacts/plans/reloaded.md',
                  plan: '## Durable step\n\nUse the persisted result.',
                  feedback: 'Add a rollback step.',
                },
              },
            },
          },
        ],
      },
    };
    const restored = transcriptReducer(initialTranscript, { type: 'mergeWindow', messages: [persistedMessage] });

    renderEntries(restored.entries);

    const card = screen.getByRole('group', { name: 'Plan approval' });
    expect(within(card).getByText('Reloaded plan')).toBeInTheDocument();
    expect(within(card).getByText('Use the persisted result.')).toBeInTheDocument();
    expect(within(card).getByRole('note', { name: 'Plan feedback' })).toHaveTextContent('Add a rollback step.');
    expect(within(card).queryByRole('button', { name: /approve|reject/i })).not.toBeInTheDocument();
  });

  it('splits the work on a suspended call so the agent question stays answerable', () => {
    renderEntries([
      assistantMessage('msg-1', [
        doneTool('call-1', 'view'),
        doneTool('call-2', 'view'),
        runningTool('call-3', 'ask_user', { question: 'Which file should I edit?' }),
        doneTool('call-4', 'view'),
        doneTool('call-5', 'view'),
      ]),
      {
        kind: 'suspension',
        id: 'susp-1',
        toolCallId: 'call-3',
        toolName: 'ask_user',
        args: {},
        suspendPayload: { question: 'Which file should I edit?' },
      },
    ]);

    expect(stretchLines()).toHaveLength(2);
    const question = screen.getByRole('group', { name: 'Which file should I edit?' });
    expect(question.closest('[data-slot="activity-stretch"]')).toBeNull();
    expect(within(question).getByText('Which file should I edit?')).toBeInTheDocument();
  });

  it('splits the work at a waiting ask_user so nothing regroups when its prompt lands', () => {
    const message = assistantMessage('msg-1', [
      doneTool('call-1', 'view'),
      doneTool('call-2', 'view'),
      doneTool('call-3', 'view'),
      runningTool('call-4', 'ask_user', {}),
      doneTool('call-5', 'view'),
    ]);
    const { rerender } = renderEntries([message]);

    const [before, after] = stretchLines();
    expect(stretchLines().map(line => line.getAttribute('aria-label'))).toEqual(['Read files', 'Read src/index.ts']);
    expect(screen.queryByRole('group', { name: 'Which file should I edit?' })).not.toBeInTheDocument();

    rerender(
      entriesView([
        message,
        {
          kind: 'suspension',
          id: 'susp-1',
          toolCallId: 'call-4',
          toolName: 'ask_user',
          args: {},
          suspendPayload: { question: 'Which file should I edit?' },
        },
      ]),
    );

    expect(stretchLines()).toEqual([before, after]);
    expect(screen.getByRole('group', { name: 'Which file should I edit?' })).toBeInTheDocument();
  });

  it('trusts the persisted result over a stale running overlay — a lost tool_end must not spin forever', () => {
    renderEntries([
      assistantMessage('msg-1', [doneTool('call-1', 'view')], {
        'call-1': { toolCallId: 'call-1', toolName: 'view', argsText: '', status: 'running', output: '' },
      }),
    ]);

    const row = screen.getByRole('group', { name: 'Read src/index.ts' });
    expect(row).toHaveAttribute('aria-busy', 'false');
    expect(within(row).queryByRole('img')).not.toBeInTheDocument();
  });

  it('renders a persisted errored result as failed even under a stale running overlay', () => {
    const toolInvocation: ToolInvocationFixture = {
      state: 'result',
      toolCallId: 'call-1',
      toolName: 'write_file',
      args: {},
      result: 'boom',
      isError: true,
    };
    renderEntries([
      assistantMessage('msg-1', [{ type: 'tool-invocation', toolInvocation }], {
        'call-1': { toolCallId: 'call-1', toolName: 'write_file', argsText: '', status: 'running', output: '' },
      }),
    ]);

    const row = screen.getByRole('group', { name: 'Wrote' });
    expect(within(row).getByRole('img', { name: 'Failed' })).toBeInTheDocument();
    expect(row).toHaveAttribute('aria-busy', 'false');
  });

  it.each(['output-error', 'output-denied'] as const)(
    'renders a persisted %s part as failed even under a stale running overlay',
    state => {
      renderEntries([
        assistantMessage(
          'msg-1',
          [
            {
              type: 'tool-invocation',
              toolInvocation: { state, toolCallId: 'call-1', toolName: 'write_file', args: {}, errorText: 'nope' },
            },
          ],
          {
            'call-1': { toolCallId: 'call-1', toolName: 'write_file', argsText: '', status: 'running', output: '' },
          },
        ),
      ]);

      const row = screen.getByRole('group', { name: 'Wrote' });
      expect(within(row).getByRole('img', { name: 'Failed' })).toBeInTheDocument();
      expect(row).toHaveAttribute('aria-busy', 'false');
    },
  );

  it('gives prose entries their own vertical margins so rows stay on a uniform rhythm', () => {
    renderEntries([
      userMessage('msg-user', 'Please run the tests'),
      assistantMessage('msg-tools', [doneTool('call-1', 'execute_command')]),
      assistantMessage('msg-text', [{ type: 'text', text: 'All 36 tests passed.' }]),
    ]);

    const userBubbleWrapper = screen.getByText('Please run the tests').closest('.ml-auto');
    expect(userBubbleWrapper).toHaveClass('my-3');

    const assistantProse = screen.getByText('All 36 tests passed.').closest('.mastra-markdown');
    expect(assistantProse).toHaveClass('my-3');
  });

  // The time a reader looks for lives in the message's action bar, so a call's line carries none of its own.
  it.each([
    {
      line: 'Ran pnpm build',
      parts: [{ ...doneTool('call-1', 'execute_command', { command: 'pnpm build' }), createdAt: PART_AT.getTime() }],
    },
    {
      line: 'Read files, searched code',
      parts: [
        { ...doneTool('call-1', 'view'), createdAt: PART_AT.getTime() },
        { ...doneTool('call-2', 'search_content'), createdAt: PART_AT.getTime() + 1000 },
        { ...doneTool('call-3', 'view'), createdAt: PART_AT.getTime() + 2000 },
      ],
    },
  ])('shows no time on the “$line” line, even when the reader hovers it', async ({ line: name, parts }) => {
    const user = userEvent.setup();
    renderEntries([assistantMessage('msg-1', parts)]);

    const line = screen.getByRole('group', { name });
    expect(line.querySelector('time')).toBeNull();

    await user.hover(within(line).getAllByRole('button')[0]);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
