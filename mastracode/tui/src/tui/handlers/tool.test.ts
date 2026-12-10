import { Container } from '@earendil-works/pi-tui';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { reconcileChatBoundarySpacers } from '../chat-boundary-reconciliation.js';
import { isChatBoundarySpacer } from '../components/chat-boundary-spacer.js';

import { DEFAULT_RENDER_COALESCE_MS } from '../render-scheduler.js';
import { clearPendingTools } from '../state.js';
import type { TUIState } from '../state.js';
import { handleGenericSuspension } from './suspension-prompt.js';
import {
  clearToolInputParsers,
  handleCodeModeSuspended,
  handleCommandExit,
  handleToolEnd,
  handleToolInputDelta,
  handleToolInputEnd,
  handleToolInputStart,
  handleShellOutput,
  handleToolStart,
  handleToolApprovalRequired,
} from './tool.js';
import type { EventHandlerContext } from './types.js';

async function flushParser(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  // Streamed args are applied by the render scheduler's coalesce timer, so the
  // wait must exceed it (`handlers/__tests__/tool.test.ts` does the same).
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(DEFAULT_RENDER_COALESCE_MS + 20);
    return;
  }
  await new Promise(resolve => setTimeout(resolve, DEFAULT_RENDER_COALESCE_MS + 20));
}

function visibleChildren(ctx: EventHandlerContext) {
  return ctx.state.chatContainer.children.filter(child => !isChatBoundarySpacer(child));
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function createToolHandlerContext(): EventHandlerContext {
  const chatContainer = new Container();
  const session = { displayState: { get: vi.fn(() => ({ toolInputBuffers: new Map() })) } };
  const state = {
    chatContainer,
    options: {},
    ui: { requestRender: vi.fn(), showOverlay: vi.fn(() => ({ hide: vi.fn() })) },
    editor: { handleInput: vi.fn() },
    inlinePromptChoices: new Map(),
    terminal: { columns: 100 },
    pendingTools: new Map(),
    pendingTaskToolIds: new Set(),
    seenToolCallIds: new Set(),
    pendingSubagents: new Map(),
    pendingAskUserComponents: new Map(),
    pendingSubmitPlanComponents: new Map(),
    allToolComponents: [],
    toolOutputExpanded: false,
    hideThinkingBlock: false,
    taskToolInsertIndex: -1,
    session,
    controller: { session },
  } as unknown as TUIState;

  return {
    state,
    addChildBeforeFollowUps: (child: any) => {
      state.chatContainer.addChild(child);
      reconcileChatBoundarySpacers(state.chatContainer);
    },
  } as EventHandlerContext;
}

describe('background placeholder opt-in', () => {
  it.each(['view', 'mastra_expert'])('reconciles trusted background metadata for %s', toolName => {
    const ctx = createToolHandlerContext();
    ctx.state.options.backgroundToolsEnabled = true;
    if (toolName === 'mastra_expert') {
      ctx.state.pluginManager = {
        getToolRenderConfig: vi.fn(() => ({ type: 'subagent', agentType: 'alexandria' })),
      } as unknown as TUIState['pluginManager'];
    }
    handleToolStart(ctx, 'background-call', toolName, {});
    handleToolEnd(ctx, 'background-call', 'Waiting', false, {
      mastra: { backgroundTask: { taskId: 'trusted-task', status: 'running' } },
    });
    expect(ctx.state.pendingTools.has('background-call') || ctx.state.pendingSubagents.has('background-call')).toBe(
      true,
    );
    handleToolEnd(ctx, 'background-call', 'Authoritative result', false, {
      mastra: { backgroundTask: { taskId: 'trusted-task', status: 'completed' } },
    });
    expect(ctx.state.pendingTools.has('background-call')).toBe(false);
    expect(ctx.state.pendingSubagents.has('background-call')).toBe(false);
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).toContain('✓ background · trusted-task');
  });

  it.each(['execute_command', 'mastra_expert'])(
    'does not infer background identity from %s output when enabled',
    toolName => {
      const ctx = createToolHandlerContext();
      ctx.state.options.backgroundToolsEnabled = true;
      if (toolName === 'mastra_expert') {
        ctx.state.pluginManager = {
          getToolRenderConfig: vi.fn(() => ({ type: 'subagent', agentType: 'alexandria' })),
        } as unknown as TUIState['pluginManager'];
      }
      handleToolStart(ctx, 'foreground-collision', toolName, {});
      handleToolEnd(ctx, 'foreground-collision', 'Background task started. Task ID: visible-demo-123', false);
      expect(ctx.state.pendingTools.has('foreground-collision')).toBe(false);
      expect(ctx.state.pendingSubagents.has('foreground-collision')).toBe(false);
      expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).not.toContain('background · visible-demo-123');
    },
  );

  it.each([undefined, false, true])('interprets ordinary tool placeholders only when enabled is true (%s)', enabled => {
    const ctx = createToolHandlerContext();
    ctx.state.options.backgroundToolsEnabled = enabled;
    handleToolStart(ctx, 'collision', 'execute_command', { command: 'printf demo' });
    handleToolEnd(ctx, 'collision', 'Deferred output without a magic prefix', false, {
      mastra: { backgroundTask: { taskId: 'visible-demo-123', status: 'running' } },
    });
    expect(ctx.state.pendingTools.has('collision')).toBe(enabled === true);
    // The shell row marks an opted-in background task as started rather than finished.
    const rendered = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(/◷ printf demo +started/.test(rendered)).toBe(enabled === true);
    expect(rendered.includes('✓ printf demo')).toBe(enabled !== true);
  });

  it.each([undefined, false, true])('interprets plugin placeholders only when enabled is true (%s)', enabled => {
    const ctx = createToolHandlerContext();
    ctx.state.options.backgroundToolsEnabled = enabled;
    ctx.state.pluginManager = {
      getToolRenderConfig: vi.fn(() => ({ type: 'subagent', agentType: 'alexandria' })),
    } as unknown as TUIState['pluginManager'];
    handleToolStart(ctx, 'collision', 'mastra_expert', { question: 'demo' });
    handleToolEnd(ctx, 'collision', 'Deferred output without a magic prefix', false, {
      mastra: { backgroundTask: { taskId: 'visible-demo-123', status: 'running' } },
    });
    expect(ctx.state.pendingSubagents.has('collision')).toBe(enabled === true);
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n')).includes('background · visible-demo-123')).toBe(
      enabled === true,
    );
  });
});

describe('task tool rendering', () => {
  afterEach(() => {
    clearToolInputParsers();
    vi.useRealTimers();
  });

  it('keeps successful task tools out of the chat tool list', () => {
    const ctx = createToolHandlerContext();

    handleToolInputStart(ctx, 'call-1', 'task_update');
    handleToolEnd(ctx, 'call-1', { content: 'Tasks updated', isError: false }, false);

    expect(ctx.state.pendingTools.has('call-1')).toBe(false);
    expect(ctx.state.pendingTaskToolIds.has('call-1')).toBe(false);
    expect(ctx.state.allToolComponents).toHaveLength(0);
    expect(ctx.state.chatContainer.children).toHaveLength(1);
  });

  it('renders task tool failures as normal tool results', () => {
    const ctx = createToolHandlerContext();

    handleToolInputStart(ctx, 'call-1', 'task_update');
    handleToolEnd(ctx, 'call-1', { content: 'Task not found: missing', isError: true }, true);

    expect(ctx.state.pendingTools.has('call-1')).toBe(false);
    expect(ctx.state.pendingTaskToolIds.has('call-1')).toBe(false);
    expect(ctx.state.allToolComponents).toHaveLength(1);
    expect(visibleChildren(ctx)).toHaveLength(2);
    expect(visibleChildren(ctx)[0]).toBe(ctx.state.allToolComponents[0]);
  });

  it('renders a live task tool failure with the full renderer, not a compact row', () => {
    const ctx = createToolHandlerContext();

    handleToolStart(ctx, 'call-1', 'task_update', { id: 'missing', status: 'completed' });
    handleToolEnd(ctx, 'call-1', { content: 'Task not found: missing', isError: true }, true);

    const component = ctx.state.allToolComponents[0] as any;
    expect(component.getChatSpacingKind()).toBe('full-tool');
    const lines = component.render(100).map((line: string) => stripAnsi(line).trimEnd());
    expect(lines).toEqual(['task_update id="missing", status="completed" ✗', '▎ Error', '▎ Task not found: missing']);
  });

  it('does not recreate task tool state when input streaming starts after tool start', () => {
    const ctx = createToolHandlerContext();

    handleToolStart(ctx, 'call-1', 'task_update', { id: 'tests', status: 'in_progress' });
    const component = ctx.state.pendingTools.get('call-1');
    const childCount = ctx.state.chatContainer.children.length;

    handleToolInputStart(ctx, 'call-1', 'task_update');

    expect(ctx.state.pendingTools.get('call-1')).toBe(component);
    expect(ctx.state.pendingTaskToolIds.has('call-1')).toBe(true);
    expect(ctx.state.chatContainer.children).toHaveLength(childCount);
  });

  it('renders regular tools without demoting previous tools', () => {
    const ctx = createToolHandlerContext();

    handleToolInputStart(ctx, 'call-1', 'view');
    const first = ctx.state.pendingTools.get('call-1')!;
    handleToolInputStart(ctx, 'call-2', 'find_files');
    const second = ctx.state.pendingTools.get('call-2')!;

    expect(visibleChildren(ctx)).toHaveLength(4);
    expect(ctx.state.chatContainer.children.some(child => isChatBoundarySpacer(child))).toBe(true);
    expect((first as any).render(100).join('\n')).not.toContain('╭──');
    expect((second as any).render(100).join('\n')).not.toContain('╭──');
  });

  it.each([false, true])(
    'preserves compact error paths before the render timer (parser advanced: %s)',
    async advanceParser => {
      const ctx = createToolHandlerContext();
      const buffers = new Map([['call-1', { toolName: 'string_replace_lsp', text: '' }]]);
      vi.mocked(ctx.state.session.displayState.get).mockReturnValue({ toolInputBuffers: buffers } as any);

      handleToolInputStart(ctx, 'call-1', 'string_replace_lsp');
      vi.useFakeTimers();
      handleToolInputDelta(
        ctx,
        'call-1',
        '{"path":"src/example.ts","old_string":"missing","new_string":"replacement"}',
      );
      if (advanceParser) await vi.advanceTimersByTimeAsync(0);
      handleToolEnd(ctx, 'call-1', { content: 'The specified text was not found.', isError: true }, false);

      const output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
      expect(output).toContain('The specified text was not found.');
      expect(output).toContain('▐edit▌src/example.ts▌ ✗');
      expect(output).not.toContain('replacement');
      expect(output).not.toContain('missing');
    },
  );

  it('regroups compact tools as streamed args arrive', async () => {
    const ctx = createToolHandlerContext();
    const buffers = new Map([
      ['call-1', { toolName: 'view', text: '' }],
      ['call-2', { toolName: 'view', text: '' }],
    ]);
    vi.mocked(ctx.state.session.displayState.get).mockReturnValue({ toolInputBuffers: buffers } as any);

    handleToolInputStart(ctx, 'call-1', 'view');
    handleToolInputDelta(ctx, 'call-1', '{"path":"src/example.ts","offset":80,"limit":90}');
    await flushParser();
    handleToolInputStart(ctx, 'call-2', 'view');
    handleToolInputDelta(ctx, 'call-2', '{"path":"src/example.ts","offset":1,"limit":25}');
    await flushParser();

    const output = stripAnsi(ctx.state.chatContainer.render(120).join('\n'));
    expect(output).toContain('view');
    expect(output).toContain('src/example.ts:80-169');
    expect(output).toContain('●───── /example.ts:1-25▌');
  });

  it('streams submit_plan args into a plan box instead of rendering a generic tool', async () => {
    const ctx = createToolHandlerContext();
    const buffers = new Map([['call-1', { toolName: 'submit_plan', text: '' }]]);
    vi.mocked(ctx.state.session.displayState.get).mockReturnValue({ toolInputBuffers: buffers } as any);

    handleToolInputStart(ctx, 'call-1', 'submit_plan');
    handleToolInputDelta(ctx, 'call-1', '{"path":".mastracode/plans/ship-it.md"}');
    await flushParser();

    expect(ctx.state.pendingTools.has('call-1')).toBe(false);
    expect(ctx.state.allToolComponents).toHaveLength(0);
    expect(ctx.state.pendingSubmitPlanComponents.has('call-1')).toBe(true);
    expect(visibleChildren(ctx)).toHaveLength(2);
    const output = stripAnsi(ctx.state.chatContainer.render(80).join('\n'));
    expect(output).toContain('.mastracode/plans/ship-it.md');
    expect(output).toContain('Submitting plan…');
  });
});

describe('compact shell description streaming', () => {
  it('never shows the streamed command before the description arrives', async () => {
    const ctx = createToolHandlerContext();
    const buffers = new Map([['call-1', { toolName: 'execute_command', text: '' }]]);
    vi.mocked(ctx.state.session.displayState.get).mockReturnValue({ toolInputBuffers: buffers } as any);
    const render = () => stripAnsi(ctx.state.chatContainer.render(100).join('\n'));

    handleToolInputStart(ctx, 'call-1', 'execute_command');
    // Models may stream `command` before `description` regardless of schema order.
    handleToolInputDelta(ctx, 'call-1', '{"command":"gh run view 123 --log-failed | grep FAIL"');
    await flushParser();
    expect(render()).not.toContain('gh run view');
    expect(render()).toMatch(/│ \S writing command \(40 chars\) /);

    handleToolInputDelta(ctx, 'call-1', ',"description":"Drilling into the failed CI job"}');
    await flushParser();
    expect(render()).toMatch(/│ \S Drilling into the failed CI job /);
    expect(render()).not.toContain('gh run view');

    handleToolInputEnd(ctx, 'call-1');
    handleToolStart(ctx, 'call-1', 'execute_command', {
      command: 'gh run view 123 --log-failed | grep FAIL',
      description: 'Drilling into the failed CI job',
    });
    expect(render()).toMatch(/│ \S Drilling into the failed CI job /);
    expect(render()).not.toContain('gh run view');
    ctx.state.pendingTools.get('call-1')?.stopLiveUpdates?.();
  });

  it('streams the description into a grouped row as it arrives', async () => {
    const ctx = createToolHandlerContext();
    const buffers = new Map([['call-1', { toolName: 'execute_command', text: '' }]]);
    vi.mocked(ctx.state.session.displayState.get).mockReturnValue({ toolInputBuffers: buffers } as any);
    const row = () =>
      stripAnsi(ctx.state.chatContainer.render(100).join('\n'))
        .split('\n')
        .map(line => line.trimEnd())
        .find(line => /^│ \S /.test(line) && !line.startsWith('│ $'));

    handleToolInputStart(ctx, 'call-1', 'execute_command');
    handleToolInputDelta(ctx, 'call-1', '{"description":"Drilling in');
    await flushParser();
    expect(row()).toMatch(/^│ \S Drilling in +\d+s │$/);

    handleToolInputDelta(ctx, 'call-1', 'to the failed CI job","command":"gh run');
    await flushParser();
    expect(row()).toMatch(/^│ \S Drilling into the failed CI job +\d+s │$/);
    handleToolInputEnd(ctx, 'call-1');
    ctx.state.pendingTools.get('call-1')?.stopLiveUpdates?.();
  });

  it('falls back to the command once args finish without a description', async () => {
    const ctx = createToolHandlerContext();
    const buffers = new Map([['call-1', { toolName: 'execute_command', text: '' }]]);
    vi.mocked(ctx.state.session.displayState.get).mockReturnValue({ toolInputBuffers: buffers } as any);

    handleToolInputStart(ctx, 'call-1', 'execute_command');
    handleToolInputDelta(ctx, 'call-1', '{"command":"git status"}');
    await flushParser();
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).not.toContain('git status');

    handleToolInputEnd(ctx, 'call-1');
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).toMatch(/│ \S git status /);
    ctx.state.pendingTools.get('call-1')?.stopLiveUpdates?.();
  });

  it('only ever adds lines as compact shell calls stream in, run, and finish', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const ctx = createToolHandlerContext();
    ctx.state.previewLines = 2;
    const buffers = new Map<string, { toolName: string; text: string }>();
    vi.mocked(ctx.state.session.displayState.get).mockReturnValue({ toolInputBuffers: buffers } as any);
    const frames: string[][] = [];
    const snap = () => frames.push(ctx.state.chatContainer.render(100));
    const call = async (id: string, argChunks: string[], output: string[]) => {
      const args = JSON.parse(argChunks.join(''));
      buffers.set(id, { toolName: 'execute_command', text: '' });
      handleToolInputStart(ctx, id, 'execute_command');
      snap();
      for (const chunk of argChunks) {
        handleToolInputDelta(ctx, id, chunk);
        await flushParser();
        snap();
      }
      handleToolInputEnd(ctx, id);
      handleToolStart(ctx, id, 'execute_command', args);
      snap();
      for (const chunk of output) {
        handleShellOutput(ctx, id, chunk, 'stdout');
        await flushParser();
        snap();
      }
      handleToolEnd(ctx, id, { content: [{ type: 'text', text: output.join('') }], isError: false }, false);
      snap();
      ctx.state.pendingTools.get(id)?.stopLiveUpdates?.();
    };

    // Command-first and description-first calls, joining a box, switching directory, and back
    await call('c1', ['{"command":"cd /tmp && ls', '","description":"Listing tmp"}'], ['a\n', 'b\nc\n']);
    await call('c2', ['{"command":"cd /tmp && cat x', '","description":"Reading x"}'], ['one\n']);
    await call('c3', ['{"description":"Reading y","command":"cd /tmp', ' && cat y"}'], ['1\n', '2\n']);
    await call('c4', ['{"command":"sed -n 1,5p', ' f.ts","description":"Reading f"}'], ['x\n']);
    await call('c5', ['{"description":"Listing opt","com', 'mand":"cd /opt && ls"}'], ['y\n', 'z\n']);
    // Strict-schema models send every nullable argument; a `cwd: null` after the command is not a directory.
    await call('c6', ['{"description":"Listing root","command":"ls"', ',"cwd":null}'], ['r\n']);

    for (let i = 1; i < frames.length; i++) {
      expect(frames[i]!.length, `frame ${i}`).toBeGreaterThanOrEqual(frames[i - 1]!.length);
    }
    const final = stripAnsi(frames.at(-1)!.join('\n'));
    expect(final.match(/╭/g)).toHaveLength(4);
  }, 20_000);

  it('marks a shell call failed from its live exit record when the result text does not say', () => {
    const ctx = createToolHandlerContext();
    handleToolStart(ctx, 'call-1', 'execute_command', { command: 'ls', description: 'Listing files' });
    // The sandbox threw: its exit event arrives before the result, which only carries `Error: …`.
    handleCommandExit(ctx, 'call-1', -1, false);
    handleToolEnd(ctx, 'call-1', 'Error: Sandbox failed to start', false);
    const output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toMatch(/✗ Listing files/);
    expect(output).toContain('└▸ Error: Sandbox failed to start');
  });

  it('labels compact shell boxes with the project root commands run in', () => {
    const ctx = createToolHandlerContext();
    ctx.state.projectInfo = { rootPath: '/work/repo' } as typeof ctx.state.projectInfo;
    handleToolStart(ctx, 'call-1', 'execute_command', {
      command: 'cd /work/repo/packages/core && ls',
      description: 'Listing',
    });
    handleToolEnd(ctx, 'call-1', 'a.ts', false);
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).toContain('$ ./packages/core');
  });

  it('marks a call rejected by input validation as failed', () => {
    const ctx = createToolHandlerContext();
    handleToolStart(ctx, 'call-1', 'execute_command', { command: 'git status' });
    // Validation failures come back as an ordinary result object, not an error result.
    handleToolEnd(ctx, 'call-1', { error: true, message: 'Tool input validation failed for execute_command.' }, false);
    const output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toContain('✗');
    expect(output).not.toContain('✓');
  });
});

describe('inline tool approval', () => {
  it('shows the prompt inline in the chat and removes it once answered', () => {
    const ctx = createToolHandlerContext();
    const respondToToolApproval = vi.fn();
    (ctx.state.session as any).respondToToolApproval = respondToToolApproval;
    (ctx.state as any).pendingApprovalDismiss = null;

    handleToolStart(ctx, 'call-1', 'execute_command', { command: 'pnpm test' });
    handleToolApprovalRequired(ctx, 'call-1', 'execute_command', { command: 'pnpm test' });

    const approval = ctx.state.activeInlineApproval;
    expect(approval).toBeDefined();
    expect(visibleChildren(ctx)).toContain(approval);
    // Compact tool rows describe the call rather than repeat it, so the prompt names the tool and its arguments.
    const rendered = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(rendered).toContain('Allow execute_command?');
    expect(rendered).toContain('command: pnpm test');
    // The choices open in place of the input.
    expect(ctx.state.inlinePromptChoices.has(approval as any)).toBe(true);

    approval!.handleInput('y');

    expect(respondToToolApproval).toHaveBeenCalledWith({ decision: 'approve', toolCallId: 'call-1' });
    expect(ctx.state.activeInlineApproval).toBeUndefined();
    expect(visibleChildren(ctx)).not.toContain(approval);
    expect(ctx.state.inlinePromptChoices.size).toBe(0);
    expect(ctx.state.pendingApprovalDismiss).toBeNull();
  });

  it('declines and removes the prompt when dismissed', () => {
    const ctx = createToolHandlerContext();
    const respondToToolApproval = vi.fn();
    (ctx.state.session as any).respondToToolApproval = respondToToolApproval;

    handleToolApprovalRequired(ctx, 'call-2', 'execute_command', { command: 'rm -rf build' });
    ctx.state.pendingApprovalDismiss?.();

    expect(respondToToolApproval).toHaveBeenCalledWith({
      decision: 'decline',
      toolCallId: 'call-2',
      declineContext: undefined,
    });
    expect(ctx.state.activeInlineApproval).toBeUndefined();
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).not.toContain('Allow');
  });

  it('names the tool and its arguments when the approval targets a different call than the visible row', () => {
    const ctx = createToolHandlerContext();
    (ctx.state.session as any).respondToToolApproval = vi.fn();

    // A wrapper tool asks approval for an inner tool under its own call id.
    handleToolStart(ctx, 'call-3', 'execute_command', { command: 'run-wrapper' });
    handleToolApprovalRequired(ctx, 'call-3', 'write_file', { path: 'src/auth.ts' });

    const output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toContain('Allow write_file?');
    expect(output).toContain('path: src/auth.ts');
  });

  it('names the command, where the row shows a description instead', () => {
    const ctx = createToolHandlerContext();
    (ctx.state.session as any).respondToToolApproval = vi.fn();
    const args = { command: 'rm -rf build', description: 'Cleaning the build output' };

    handleToolStart(ctx, 'call-5', 'execute_command', args);
    handleToolApprovalRequired(ctx, 'call-5', 'execute_command', args);

    const output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toContain('Allow execute_command?');
    expect(output).toContain('command: rm -rf build');
  });

  it('names the tool when no row shows the call', () => {
    const ctx = createToolHandlerContext();
    (ctx.state.session as any).respondToToolApproval = vi.fn();

    handleToolApprovalRequired(ctx, 'call-4', 'mcp_search', { query: 'release notes' });

    const output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toContain('Allow mcp_search?');
    expect(output).toContain('query: release notes');
  });
});

describe('paused Code Mode calls', () => {
  const code = "await tools['mastra_linear.save_comment']({ issueId: 'COR-1683', body: 'Done' });";

  it('shows finished calls and the suspended one from the suspend payload, until the result arrives', () => {
    const ctx = createToolHandlerContext();
    handleToolStart(ctx, 'exec-1', 'execute', { code });
    handleCodeModeSuspended(ctx, 'exec-1', {
      type: 'code-mode-suspended',
      checkpoint: 'cp-1',
      call: { key: 'call-2', tool: 'deploy' },
      suspendPayload: { reason: 'confirm' },
      toolCalls: [
        { key: 'call-1', tool: 'mastra_linear.get_issue', status: 'success', input: { id: 'COR-1' }, durationMs: 9 },
      ],
      toolCallsOmitted: 4,
    });

    let output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toMatch(/✓ mastra_linear\.get_issue \[id=COR-1\]\s+9ms/);
    expect(output).toMatch(/◷ deploy\s+suspended/);
    expect(output).toContain('… 4 more calls not recorded');
    expect(output.indexOf('get_issue')).toBeLessThan(output.indexOf('◷ deploy'));

    handleToolEnd(ctx, 'exec-1', { success: true, result: 'shipped', toolCalls: [] }, false);
    output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toContain('→ shipped');
    expect(output).not.toContain('◷ deploy');
  });

  it('answers a nested suspend and draws the resumed result on the same row', async () => {
    const ctx = createToolHandlerContext();
    Object.assign(ctx.state.session as any, {
      respondToToolSuspension: vi.fn(async () => {}),
      subscribe: vi.fn(() => () => {}),
    });
    Object.assign(ctx.state as any, { pendingInlineQuestions: [], activeInlineQuestion: undefined });
    const payload = {
      type: 'code-mode-suspended',
      checkpoint: 'cp',
      call: { key: 'call-2', tool: 'askHuman' },
      suspendPayload: { question: 'Pick a color' },
      resumeSchema: { type: 'object', properties: { color: { type: 'string' } }, required: ['color'] },
      toolCalls: [{ key: 'call-1', tool: 'getItem', status: 'success', durationMs: 3 }],
    };
    handleToolStart(ctx, 'exec-7', 'execute', { code });
    handleCodeModeSuspended(ctx, 'exec-7', payload);
    const answered = handleGenericSuspension(ctx, 'exec-7', 'execute', payload);
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).toContain('askHuman is waiting for input');

    for (const char of 'teal') ctx.state.activeInlineQuestion!.handleInput(char);
    ctx.state.activeInlineQuestion!.handleInput('\r');
    await answered;
    expect(ctx.state.session.respondToToolSuspension).toHaveBeenCalledWith({
      toolCallId: 'exec-7',
      resumeData: { color: 'teal' },
    });

    // The parked run's end forgets pending rows before the resumed call finishes.
    clearPendingTools(ctx.state);
    handleToolEnd(ctx, 'exec-7', { success: true, result: { color: 'teal' }, toolCalls: [] }, false);
    const output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toContain('→ {"color":"teal"}');
    expect(output).not.toContain('◷ askHuman');
  });

  it('finds a resumed row for its next suspension, approval and result', async () => {
    const ctx = createToolHandlerContext();
    Object.assign(ctx.state.session as any, {
      respondToToolSuspension: vi.fn(async () => {}),
      respondToToolApproval: vi.fn(),
      subscribe: vi.fn(() => () => {}),
    });
    Object.assign(ctx.state as any, { pendingInlineQuestions: [], activeInlineQuestion: undefined });
    const suspendOn = (key: string, tool: string) => ({
      type: 'code-mode-suspended',
      checkpoint: 'cp',
      call: { key, tool },
      resumeSchema: { type: 'object', properties: { ok: { type: 'string' } } },
      toolCalls: [],
    });
    const screen = () => stripAnsi(ctx.state.chatContainer.render(100).join('\n'));

    handleToolStart(ctx, 'exec-8', 'execute', { code });
    handleCodeModeSuspended(ctx, 'exec-8', suspendOn('k1', 'first_wait'));
    const first = handleGenericSuspension(ctx, 'exec-8', 'execute', suspendOn('k1', 'first_wait'));
    ctx.state.activeInlineQuestion!.handleInput('\r');
    await first;
    await vi.waitFor(() => expect(ctx.state.activeInlineQuestion).toBeUndefined());
    // The parked run ends, then the resumed run suspends again on another nested call.
    clearPendingTools(ctx.state);
    handleCodeModeSuspended(ctx, 'exec-8', suspendOn('k2', 'second_wait'));
    expect(screen()).toMatch(/◷ second_wait\s+suspended/);

    const second = handleGenericSuspension(ctx, 'exec-8', 'execute', suspendOn('k2', 'second_wait'));
    ctx.state.activeInlineQuestion!.handleInput('\r');
    await second;
    await vi.waitFor(() => expect(ctx.state.activeInlineQuestion).toBeUndefined());
    clearPendingTools(ctx.state);

    // A nested approval in the next resumed run reaches the same row.
    handleToolApprovalRequired(ctx, 'exec-8', 'save', { id: 1 });
    expect(screen()).toMatch(/◷ save \[id=1\]\s+awaiting approval/);
    ctx.state.activeInlineApproval!.handleInput('y');

    // A background placeholder is not the end of the call: the row stays reachable.
    ctx.state.options.backgroundToolsEnabled = true;
    handleToolEnd(ctx, 'exec-8', 'Waiting', false, {
      mastra: { backgroundTask: { taskId: 'bg-1', status: 'running' } },
    });
    ctx.state.pendingTools.delete('exec-8');
    handleToolEnd(ctx, 'exec-8', { success: true, result: 'done', toolCalls: [] }, false);
    expect(screen()).toContain('→ done');

    // Once ended, later events for the id no longer reach the row.
    handleCodeModeSuspended(ctx, 'exec-8', suspendOn('k3', 'late_wait'));
    expect(screen()).not.toContain('late_wait');
  });

  it('ignores suspend payloads that are not Code Mode suspensions', () => {
    const ctx = createToolHandlerContext();
    handleToolStart(ctx, 'exec-2', 'execute', { code });
    const before = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    handleCodeModeSuspended(ctx, 'exec-2', { question: 'Continue?' });
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).toBe(before);
  });

  it('shows the nested tool waiting for approval on the Code Mode row', () => {
    const ctx = createToolHandlerContext();
    (ctx.state.session as any).respondToToolApproval = vi.fn();
    handleToolStart(ctx, 'exec-3', 'execute', { code });
    handleToolApprovalRequired(ctx, 'exec-3', 'mastra_linear.save_comment', { issueId: 'COR-1683', body: 'Done' });

    const output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toMatch(/◷ mastra_linear\.save_comment \[issueId=COR-1683, body=Done\]\s+awaiting approval/);
    expect(output).toContain('Allow mastra_linear.save_comment?');
  });

  it.each([
    ['approve', 'y'],
    ['always allow', 'a'],
    ['yolo', 'Y'],
    ['decline', 'n'],
  ])('stops showing the nested tool as awaiting approval once answered (%s)', (_label, key) => {
    const ctx = createToolHandlerContext();
    (ctx.state.session as any).respondToToolApproval = vi.fn();
    (ctx.state.session as any).state = { set: vi.fn(async () => {}) };
    handleToolStart(ctx, 'exec-5', 'execute', { code });
    handleToolApprovalRequired(ctx, 'exec-5', 'mastra_linear.save_comment', { issueId: 'COR-1683', body: 'Done' });
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).toContain('awaiting approval');

    ctx.state.activeInlineApproval!.handleInput(key);
    expect((ctx.state.session as any).respondToToolApproval).toHaveBeenCalled();
    let output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).not.toContain('awaiting approval');
    expect(output).not.toContain('Allow mastra_linear.save_comment?');

    // The approved call continues and finishes normally.
    handleToolEnd(ctx, 'exec-5', { success: true, result: 'commented', toolCalls: [] }, false);
    output = stripAnsi(ctx.state.chatContainer.render(100).join('\n'));
    expect(output).toContain('→ commented');
  });

  it('treats an approval with the same tool name but other args as nested', () => {
    const ctx = createToolHandlerContext();
    (ctx.state.session as any).respondToToolApproval = vi.fn();
    handleToolStart(ctx, 'exec-6', 'execute', { code });
    handleToolApprovalRequired(ctx, 'exec-6', 'execute', { code: 'return 1;' });
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).toMatch(
      /◷ execute \[code=return 1;\]\s+awaiting approval/,
    );
  });

  it('leaves approvals of other tools alone', () => {
    const ctx = createToolHandlerContext();
    (ctx.state.session as any).respondToToolApproval = vi.fn();
    handleToolStart(ctx, 'wrap-1', 'execute_command', { command: 'run-wrapper' });
    const component = ctx.state.pendingTools.get('wrap-1')!;
    const setPause = vi.spyOn(component as any, 'setCodeModePause');
    handleToolApprovalRequired(ctx, 'wrap-1', 'write_file', { path: 'src/auth.ts' });
    ctx.state.activeInlineApproval!.handleInput('y');
    expect(setPause).not.toHaveBeenCalled();
  });

  it('adds no waiting row when the Code Mode call itself needs approval', () => {
    const ctx = createToolHandlerContext();
    (ctx.state.session as any).respondToToolApproval = vi.fn();
    handleToolStart(ctx, 'exec-4', 'execute', { code });
    handleToolApprovalRequired(ctx, 'exec-4', 'execute', { code });
    expect(stripAnsi(ctx.state.chatContainer.render(100).join('\n'))).not.toContain('awaiting approval');
  });
});
