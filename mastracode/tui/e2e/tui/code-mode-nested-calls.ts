import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { writePluginPackageLink, writePluginRegistry } from './plugins.js';
import type { McE2eScenario } from './types.js';

const TOOL_NAME = 'e2e_run_code';
const HISTORY_THREAD_TITLE = 'E2E Code Mode history fixture';

/** A final result in the Code Mode contract shape, returned by a plugin tool so the live run is deterministic. */
const LIVE_RESULT = {
  success: true,
  result: { count: 2 },
  logs: ['fetched 2 comments'],
  toolCalls: [
    {
      key: 'call-1',
      tool: 'mastra_linear.list_comments',
      status: 'success',
      input: { issueId: 'COR-1683' },
      output: [{ id: 'c1' }, { id: 'c2' }],
      durationMs: 120,
    },
    {
      key: 'call-2',
      tool: 'mastra_linear.get_issue',
      status: 'error',
      input: { id: 'COR-9' },
      error: { message: 'Issue not found', name: 'NotFoundError' },
      durationMs: 1500,
    },
  ],
  toolCallsOmitted: 3,
};

function quoteSql(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * `execute` is the tool's body: the source of an async function of `(input, context)`. `extraTools`
 * is source for more entries of the plugin's `tools` object.
 */
function writeCodeModePlugin(
  projectDir: string,
  execute = `async () => (${JSON.stringify(LIVE_RESULT)})`,
  extraTools = '',
): string {
  const pluginDir = join(projectDir, 'fixtures', 'plugins', 'code-mode-plugin');
  const pluginSrcDir = join(pluginDir, 'src');
  mkdirSync(pluginSrcDir, { recursive: true });
  writePluginPackageLink(pluginDir);

  writeFileSync(
    join(pluginSrcDir, 'index.ts'),
    `import { createTool, defineMastraCodePlugin, z } from 'mastracode/plugin';

export default defineMastraCodePlugin({
  id: 'e2e.local-plugin',
  name: 'E2E Local Plugin',
  description: 'Plugin used by Mastra Code E2E tests.',
  tools: {
    ${TOOL_NAME}: {
      tool: createTool({
        id: '${TOOL_NAME}',
        description: 'Run a JavaScript program that calls tools, returning a Code Mode result.',
        inputSchema: z.object({ code: z.string() }),
        execute: ${execute},
      }),
    },${extraTools}
  },
});
`,
  );

  return pluginDir;
}

/** A stored thread with a failed Code Mode call that reports nested calls and an older one that does not. */
function seedHistoryThread(dbPath: string): void {
  const now = new Date('2026-06-11T18:30:00.000Z');
  const resourceId = 'mc-e2e-code-mode-history-resource';
  const threadId = 'thread-mc-e2e-code-mode-history';
  const userContent = JSON.stringify({
    format: 2,
    parts: [{ type: 'text', text: 'Load the Code Mode history fixture.' }],
  });
  const assistantContent = JSON.stringify({
    format: 2,
    parts: [
      { type: 'text', text: 'Code Mode history answer begins.' },
      {
        type: 'tool-call',
        toolCallId: 'code-mode-history-nested',
        toolName: 'execute',
        args: {
          code: "const pages = await tools['mastra_notion.search']({ query: 'roadmap' });\nreturn pages.map(p => p.id);",
        },
      },
      {
        type: 'tool-result',
        toolCallId: 'code-mode-history-nested',
        toolName: 'execute',
        result: {
          success: false,
          error: { message: 'pages.map is not a function', name: 'TypeError', line: 2 },
          logs: [],
          toolCalls: [
            {
              key: 'call-1',
              tool: 'mastra_notion.search',
              status: 'success',
              input: { query: 'roadmap' },
              output: { results: [] },
              durationMs: 42,
            },
            // Cut off before it finished, so it has no duration.
            {
              key: 'call-2',
              tool: 'mastra_notion.fetch',
              status: 'suspended',
              input: { id: 'page-1' },
            },
          ],
        },
        isError: false,
      },
      {
        type: 'tool-call',
        toolCallId: 'code-mode-history-legacy',
        toolName: 'execute',
        args: { code: "return 'legacy core result';" },
      },
      {
        type: 'tool-result',
        toolCallId: 'code-mode-history-legacy',
        toolName: 'execute',
        result: { success: true, result: 'legacy core result', logs: ['legacy log line'] },
        isError: false,
      },
      { type: 'text', text: 'Code Mode history answer complete.' },
      // Two calls left paused, with the records core keeps for them in the message metadata.
      {
        type: 'tool-call',
        toolCallId: 'code-mode-history-suspended',
        toolName: 'execute',
        args: { code: "await tools['deploy']({ env: 'staging' });" },
      },
      {
        type: 'tool-call',
        toolCallId: 'code-mode-history-approval',
        toolName: 'execute',
        args: { code: "await tools['mastra_linear.save_comment']({ issueId: 'COR-7', body: 'Shipped' });" },
      },
    ],
    metadata: {
      suspendedTools: {
        'code-mode-history-suspended': {
          toolCallId: 'code-mode-history-suspended',
          toolName: 'execute',
          args: { code: "await tools['deploy']({ env: 'staging' });" },
          type: 'suspension',
          suspendPayload: {
            type: 'code-mode-suspended',
            checkpoint: 'cp-history',
            call: { key: 'call-2', tool: 'deploy' },
            suspendPayload: { reason: 'confirm deploy' },
            toolCalls: [
              {
                key: 'call-1',
                tool: 'mastra_linear.get_issue',
                status: 'success',
                input: { id: 'COR-7' },
                durationMs: 15,
              },
            ],
            toolCallsOmitted: 5,
          },
        },
      },
      pendingToolApprovals: {
        'code-mode-history-approval': {
          toolCallId: 'code-mode-history-approval',
          toolName: 'mastra_linear.save_comment',
          args: { issueId: 'COR-7', body: 'Shipped' },
          parentToolName: 'execute',
          parentArgs: { code: "await tools['mastra_linear.save_comment']({ issueId: 'COR-7', body: 'Shipped' });" },
          type: 'approval',
        },
      },
    },
  });
  const sql = `
insert into mastra_threads (id, resourceId, title, metadata, createdAt, updatedAt)
values (${quoteSql(threadId)}, ${quoteSql(resourceId)}, ${quoteSql(HISTORY_THREAD_TITLE)}, '{}', ${quoteSql(now.toISOString())}, ${quoteSql(now.toISOString())});
insert into mastra_messages (id, thread_id, content, role, type, createdAt, resourceId)
values
  ('msg-mc-e2e-code-mode-user', ${quoteSql(threadId)}, ${quoteSql(userContent)}, 'user', 'v2', ${quoteSql(now.toISOString())}, ${quoteSql(resourceId)}),
  ('msg-mc-e2e-code-mode-assistant', ${quoteSql(threadId)}, ${quoteSql(assistantContent)}, 'assistant', 'v2', ${quoteSql(new Date(now.getTime() + 1000).toISOString())}, ${quoteSql(resourceId)});
`;
  execFileSync('sqlite3', [dbPath], { input: sql });
}

export const codeModeNestedCallsScenario: McE2eScenario = {
  name: 'code-mode-nested-calls',
  description: 'Render the nested tool calls of a finished Code Mode call, live and when its thread is loaded.',
  testName: 'renders Code Mode nested calls live and from history',
  useOpenAIModel: true,
  aimockFixture: 'code-mode-nested-calls.json',
  prepare({ projectDir, dbPath }) {
    writePluginRegistry(projectDir, writeCodeModePlugin(projectDir));
    seedHistoryThread(dbPath);
  },
  async inProcessApp({ homeDir, projectDir, startMastraCodeApp }) {
    const { PluginManager } = await import('@mastra/code-sdk/plugins/manager');
    return startMastraCodeApp({
      config: {
        pluginManager: new PluginManager({ projectRoot: projectDir, configDir: '.mastracode', homeDir }),
      },
    });
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Resource ID:/i, terminal);

    terminal.submit('Run the Code Mode program.');
    await runtime.waitForScreenText(/Code Mode program finished\./, terminal, 12_000);
    await runtime.waitForScreenText(/▐e2e_run_code▌const comments = await tools/, terminal, 8_000);
    await runtime.waitForScreenText(/✓ mastra_linear\.list_comments \[issueId=COR-1683\]\s+120ms/, terminal, 8_000);
    await runtime.waitForScreenText(/✗ mastra_linear\.get_issue \[id=COR-9\]\s+1\.5s/, terminal, 8_000);
    await runtime.waitForScreenText(/└▸ NotFoundError: Issue not found/, terminal, 8_000);
    await runtime.waitForScreenText(/… 3 more calls not recorded/, terminal, 8_000);
    await runtime.waitForScreenText(/→ \{"count":2\}/, terminal, 8_000);
    await runtime.waitForScreenText(/log fetched 2 comments/, terminal, 8_000);
    runtime.printScreen('live Code Mode call', terminal);

    terminal.write('\x05'); // Ctrl+E: the expanded call also shows the whole program.
    await runtime.waitForScreenText(/return \{ count: comments\.length \};/, terminal, 8_000);
    runtime.printScreen('expanded Code Mode call', terminal);
    terminal.write('\x05');

    terminal.submit('/threads');
    await runtime.waitForScreenText(new RegExp(HISTORY_THREAD_TITLE), terminal, 8_000);
    terminal.write('Code Mode history');
    await runtime.waitForScreenText(new RegExp(HISTORY_THREAD_TITLE), terminal, 8_000);
    terminal.write('\r');

    await runtime.waitForScreenText(/Code Mode history answer complete/, terminal, 8_000);
    await runtime.waitForScreenText(/▐execute▌const pages = await tools.*\(\+1 line\)/, terminal, 8_000);
    await runtime.waitForScreenText(/✓ mastra_notion\.search \[query=roadmap\]\s+42ms/, terminal, 8_000);
    await runtime.waitForScreenText(/◷ mastra_notion\.fetch \[id=page-1\]\s+suspended(?! ·)/, terminal, 8_000);
    await runtime.waitForScreenText(/✗ TypeError: pages\.map is not a function \(line 2\)/, terminal, 8_000);
    // A Code Mode result without toolCalls still renders its result and logs.
    await runtime.waitForScreenText(/→ legacy core result/, terminal, 8_000);
    await runtime.waitForScreenText(/log legacy log line/, terminal, 8_000);
    // Paused calls rebuild their rows from the stored suspension and approval records.
    await runtime.waitForScreenText(/✓ mastra_linear\.get_issue \[id=COR-7\]\s+15ms/, terminal, 8_000);
    await runtime.waitForScreenText(/◷ deploy\s+suspended/, terminal, 8_000);
    await runtime.waitForScreenText(/… 5 more calls not recorded/, terminal, 8_000);
    await runtime.waitForScreenText(
      /◷ mastra_linear\.save_comment \[issueId=COR-7, body=Shipped\]\s+awaiting approval/,
      terminal,
      8_000,
    );
    runtime.printScreen('loaded Code Mode history', terminal);

    terminal.keyCtrlC();
  },
  verifyAimockRequests(requests) {
    if (requests.length !== 2) {
      throw new Error(`Expected the Code Mode scenario to make 2 AIMock requests, received ${requests.length}`);
    }
    const serialized = JSON.stringify(requests);
    // The model sees the result it was given; the TUI renders nested rows from that same result.
    if (!serialized.includes('call_code_mode_live') || !serialized.includes('mastra_linear.list_comments')) {
      throw new Error('Expected the AIMock request flow to include the Code Mode tool call and its result');
    }
  },
};

/**
 * Pauses like the Code Mode package: a program marked `approve-me` asks approval for a nested tool,
 * any other one suspends on a nested `suspend()` with the calls that finished before it and the nested
 * tool's resume schema, then finishes with the answer once resumed.
 */
const PAUSING_EXECUTE = `async (input, context) => {
  const agent = context?.agent ?? context;
  const getIssue = { key: 'call-1', tool: 'mastra_linear.get_issue', status: 'success', input: { id: 'COR-1683' }, durationMs: 80 };
  if (agent?.resumeData) {
    return {
      success: true,
      result: { deployed: agent.resumeData.env },
      toolCalls: [getIssue, { key: 'call-2', tool: 'deploy', status: 'success', input: agent.resumeData, durationMs: 5 }],
    };
  }
  if (input.code.includes('approve-me')) {
    await agent.suspend(
      { type: 'approval' },
      { requireToolApproval: { toolName: 'mastra_linear.save_comment', args: { issueId: 'COR-1683', body: 'Done' } } },
    );
    return;
  }
  await agent.suspend({
    type: 'code-mode-suspended',
    checkpoint: 'cp-live',
    call: { key: 'call-2', tool: 'deploy' },
    suspendPayload: { question: 'Which environment should deploy run in?' },
    resumeSchema: {
      type: 'object',
      properties: { env: { enum: ['staging', 'prod'] }, note: { type: 'string' } },
      required: ['env'],
    },
    toolCalls: [getIssue],
    toolCallsOmitted: 2,
  });
}`;

/** A plain (non-Code-Mode) tool that suspends for a confirmation, with its resume schema on the tool. */
const PLAIN_SUSPENDING_TOOL = `
    e2e_confirm_deploy: {
      tool: createTool({
        id: 'e2e_confirm_deploy',
        description: 'Ask the user to confirm a deploy.',
        inputSchema: z.object({ env: z.string() }),
        suspendSchema: z.object({ message: z.string() }),
        resumeSchema: z.object({ approved: z.boolean() }),
        execute: async (input, context) => {
          const agent = context?.agent ?? context;
          if (agent?.resumeData) return { deployed: agent.resumeData.approved === true, env: input.env };
          await agent.suspend({ message: 'Deploy to ' + input.env + '?' });
        },
      }),
    },`;

export const codeModePausedCallsScenario: McE2eScenario = {
  name: 'code-mode-paused-calls',
  description:
    'Render what a live Code Mode call waits on (a nested approval, a nested suspend), and answer suspended tools from the TUI.',
  testName: 'renders paused Code Mode calls and resumes suspended tools from the TUI',
  useOpenAIModel: true,
  aimockFixture: 'code-mode-paused-calls.json',
  // Approvals must reach the TUI rather than being auto-approved.
  env: () => ({ MASTRACODE_YOLO: null }),
  prepare({ projectDir }) {
    writePluginRegistry(projectDir, writeCodeModePlugin(projectDir, PAUSING_EXECUTE, PLAIN_SUSPENDING_TOOL));
  },
  async inProcessApp({ homeDir, projectDir, startMastraCodeApp }) {
    const { PluginManager } = await import('@mastra/code-sdk/plugins/manager');
    return startMastraCodeApp({
      config: {
        initialState: { yolo: false },
        pluginManager: new PluginManager({ projectRoot: projectDir, configDir: '.mastracode', homeDir }),
      },
    });
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    await runtime.waitForScreenText(/Resource ID:/i, terminal);

    terminal.submit('Run the Code Mode program that needs approval.');
    await runtime.waitForScreenText(/Allow e2e_run_code\?/, terminal, 12_000);
    terminal.write('y');
    await runtime.waitForScreenText(/Allow mastra_linear\.save_comment\?/, terminal, 12_000);
    await runtime.waitForScreenText(
      /◷ mastra_linear\.save_comment \[issueId=COR-1683, body=Done\]\s+awaiting approval/,
      terminal,
      8_000,
    );
    runtime.printScreen('nested approval', terminal);
    terminal.write('n');
    await runtime.waitForScreenText(/Nested approval declined\./, terminal, 12_000);

    terminal.submit('Run the Code Mode program that suspends.');
    await runtime.waitForScreenText(/Allow e2e_run_code\?/, terminal, 12_000);
    terminal.write('y');
    await runtime.waitForScreenText(/✓ mastra_linear\.get_issue \[id=COR-1683\]\s+80ms/, terminal, 12_000);
    await runtime.waitForScreenText(/◷ deploy\s+suspended/, terminal, 8_000);
    await runtime.waitForScreenText(/… 2 more calls not recorded/, terminal, 8_000);
    // The resume prompt names the nested tool and its own question, with one input per schema field.
    await runtime.waitForScreenText(/deploy is waiting for input \(in e2e_run_code\)/, terminal, 8_000);
    await runtime.waitForScreenText(/question: Which environment should deploy run in\?/, terminal, 8_000);
    runtime.printScreen('nested suspend prompt', terminal);
    terminal.write('\x1b[B'); // env: pick "prod"
    terminal.write('\r');
    await runtime.waitForScreenText(
      /note \(string\) \(optional: leave empty to skip, type "" for an empty string\)/,
      terminal,
      8_000,
    );
    terminal.write('ship it');
    terminal.write('\r');
    await runtime.waitForScreenText(/Code Mode program resumed\./, terminal, 12_000);
    await runtime.waitForScreenText(/✓ deploy \[env=prod, note=ship it\]\s+5ms/, terminal, 8_000);
    await runtime.waitForScreenText(/→ \{"deployed":"prod"\}/, terminal, 8_000);
    runtime.printScreen('nested suspend answered', terminal);

    // A plain tool's suspension gets the same prompt, built from the tool's own resume schema.
    terminal.submit('Run the plain suspending tool.');
    await runtime.waitForScreenText(/Allow e2e_confirm_deploy\?/, terminal, 12_000);
    terminal.write('y');
    await runtime.waitForScreenText(/e2e_confirm_deploy is waiting for input/, terminal, 12_000);
    await runtime.waitForScreenText(/message: Deploy to prod\?/, terminal, 8_000);
    runtime.printScreen('plain suspend prompt', terminal);
    terminal.write('\r'); // approved: the first option, true
    await runtime.waitForScreenText(/Plain tool resumed\./, terminal, 12_000);
    runtime.printScreen('plain suspend answered', terminal);

    terminal.keyCtrlC();
  },
  verifyAimockRequests(requests) {
    // Each answered pause (the declined approval, the two answered suspensions) sends one follow-up.
    if (requests.length !== 6) {
      throw new Error(`Expected the paused Code Mode scenario to make 6 AIMock requests, received ${requests.length}`);
    }
    const serialized = JSON.stringify(requests);
    for (const needle of ['call_code_mode_approval', 'call_code_mode_suspend', 'call_plain_suspend', 'ship it']) {
      if (!serialized.includes(needle)) throw new Error(`Expected the AIMock request flow to include ${needle}`);
    }
  },
};
