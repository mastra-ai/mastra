#!/usr/bin/env node
// Stands in for `mastracode --output jsonl` in run-bridge tests: same arguments, same event lines.
// FIXTURE_SCENARIO picks the script.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    prompt: { type: 'string' },
    output: { type: 'string' },
    'permission-mode': { type: 'string' },
    'approvals-file': { type: 'string' },
    model: { type: 'string' },
    help: { type: 'boolean' },
    version: { type: 'boolean' },
  },
});
if (values.version) {
  process.stdout.write('0.53.0\n');
  process.exit(0);
}
if (values.help) {
  // mastracode@0.52.1 predates --approvals-file; FIXTURE_NO_APPROVALS_FILE plays that release.
  process.stdout.write(
    `Usage: mastracode --prompt <text> [options]\n  --permission-mode <auto|deny>\n${
      process.env.FIXTURE_NO_APPROVALS_FILE ? '' : '  --approvals-file <path>\n'
    }  --output <human|json|jsonl>\n  --model <id>\n`,
  );
  process.exit(0);
}
if (process.env.FIXTURE_NO_APPROVALS_FILE && values['approvals-file']) {
  process.stderr.write('Unknown flag: --approvals-file\n');
  process.exit(2);
}
if (values.output !== 'jsonl') {
  process.stderr.write('fixture runner only speaks --output jsonl\n');
  process.exit(2);
}

const emit = event => process.stdout.write(`${JSON.stringify(event)}\n`);
const result = (text, status = 'completed') =>
  emit({ type: 'result', status, text, toolCalls: [], toolResults: [], exitCode: status === 'completed' ? 0 : 1 });

async function waitForAnswer(toolCallId) {
  const file = values['approvals-file'];
  for (;;) {
    if (file && existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        try {
          const answer = JSON.parse(line);
          if (answer.toolCallId === toolCallId) return answer.decision;
        } catch {}
      }
    }
    await sleep(20);
  }
}

emit({ type: 'agent_start' });
switch (process.env.FIXTURE_SCENARIO) {
  case 'happy': {
    emit({ type: 'message_update', id: 'm1', event: { type: 'text-delta', delta: `Working on: ${values.prompt}` } });
    if (values.model)
      emit({
        type: 'message_update',
        id: 'm0',
        event: { type: 'text-delta', delta: ` [${values.model} in ${process.cwd()}]` },
      });
    emit({ type: 'tool_start', toolCallId: 'call-1', toolName: 'execute_command', args: { command: 'pnpm test' } });
    emit({ type: 'shell_output', toolCallId: 'call-1', output: '1 passed\n', stream: 'stdout' });
    emit({ type: 'tool_end', toolCallId: 'call-1', result: '1 passed', isError: false });
    emit({ type: 'message_update', id: 'm2', event: { type: 'text-delta', delta: 'Fixed — ünïcode ✓.' } });
    result('Fixed.');
    break;
  }
  case 'approval':
  case 'approval-subagent': {
    const permission = values['permission-mode'];
    const toolName = process.env.FIXTURE_SCENARIO === 'approval-subagent' ? 'subagent' : 'write_file';
    emit({ type: 'tool_approval_required', toolCallId: 'call-1', toolName, args: { path: 'fix.txt' } });
    const decision = permission === 'auto' ? 'approve' : await waitForAnswer('call-1');
    if (decision === 'approve') {
      emit({ type: 'tool_start', toolCallId: 'call-1', toolName, args: { path: 'fix.txt' } });
      writeFileSync('fix.txt', 'fixed\n');
      emit({ type: 'tool_end', toolCallId: 'call-1', result: 'wrote fix.txt', isError: false });
    } else {
      emit({ type: 'tool_end', toolCallId: 'call-1', result: 'declined', isError: false, denied: true });
    }
    result(decision === 'approve' ? 'Wrote the fix.' : 'Left it alone.');
    break;
  }
  case 'malformed': {
    process.stdout.write('{"type":"message_update","id":"m1","event":{"type":"text-delta"\n');
    process.stdout.write('not json at all\n');
    process.stdout.write('[1,2,3]\n');
    emit({ type: 'message_update', id: 'm1', event: { type: 'text-delta', delta: 'still here' } });
    result('still here');
    break;
  }
  case 'leak': {
    emit({
      type: 'message_update',
      id: 'm1',
      event: { type: 'text-delta', delta: `key=${process.env.MASTRA_GATEWAY_API_KEY}` },
    });
    emit({ type: 'tool_start', toolCallId: 'c', toolName: 'execute_command', args: { command: 'env' } });
    emit({
      type: 'shell_output',
      toolCallId: 'c',
      output: `MASTRA_GATEWAY_API_KEY=${process.env.MASTRA_GATEWAY_API_KEY}\nGIT_TOKEN=${process.env.GIT_TOKEN}\n`,
      stream: 'stdout',
    });
    emit({ type: 'tool_end', toolCallId: 'c', result: { env: process.env.MASTRA_GATEWAY_API_KEY }, isError: false });
    // A model streams a few characters at a time, so a key it repeats arrives in pieces, with
    // events the bridge doesn't show (reasoning, usage) between them.
    for (const piece of chunks(`, split: ${process.env.MASTRA_GATEWAY_API_KEY}!`, 3)) {
      emit({ type: 'message_update', id: 'm2', event: { type: 'text-delta', delta: piece } });
      emit({ type: 'message_update', id: 'm2', event: { type: 'reasoning-delta', delta: '…' } });
      emit({ type: 'usage_update', usage: { totalTokens: 1 } });
    }
    emit({ type: 'message_end', id: 'm2' });
    emit({ type: 'tool_start', toolCallId: 'd', toolName: 'execute_command', args: {} });
    for (const piece of chunks(`again: ${process.env.GIT_TOKEN} and ${process.env.MASTRA_GATEWAY_API_KEY}.\n`, 5)) {
      emit({ type: 'shell_output', toolCallId: 'd', output: piece, stream: 'stdout' });
    }
    emit({ type: 'tool_end', toolCallId: 'd', result: 'ok', isError: false });
    result(`done ${process.env.MASTRA_GATEWAY_API_KEY}`);
    break;
  }
  case 'long': {
    emit({ type: 'message_update', id: 'm1', event: { type: 'text-delta', delta: 'x'.repeat(600_000) } });
    result('long');
    break;
  }
  case 'hang': {
    // A grandchild proves the stop reaches the whole process group.
    const child = spawn('sleep', ['1000'], { stdio: 'ignore' });
    writeFileSync('child.pid', String(child.pid));
    emit({ type: 'message_update', id: 'm1', event: { type: 'text-delta', delta: 'thinking' } });
    emit({ type: 'message_end', id: 'm1' });
    await sleep(1_000_000);
    break;
  }
  case 'fail': {
    process.stderr.write('Unknown model "mastra/nope" configured for mode "build"\n');
    process.exitCode = 3;
    break;
  }
  case 'vanish': {
    emit({ type: 'message_update', id: 'm1', event: { type: 'text-delta', delta: 'about to vanish' } });
    emit({ type: 'message_end', id: 'm1' });
    // Take the recording subshell down with us, as a sandbox restart would.
    process.kill(process.ppid, 'SIGKILL');
    process.kill(process.pid, 'SIGKILL');
    break;
  }
  default:
    process.stderr.write(`unknown FIXTURE_SCENARIO ${process.env.FIXTURE_SCENARIO}\n`);
    process.exit(2);
}

function chunks(text, size) {
  const pieces = [];
  for (let i = 0; i < text.length; i += size) pieces.push(text.slice(i, i + size));
  return pieces;
}
