import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentControllerEvent } from '@mastra/core/agent-controller';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { approvalsFilePolicy } from './approvals-file.js';
import type { ApprovalsFilePolicy } from './approvals-file.js';
import { denyPolicy } from './policy.js';

type ApprovalEvent = Extract<AgentControllerEvent, { type: 'tool_approval_required' }>;

function approval(toolCallId: string): ApprovalEvent {
  return { type: 'tool_approval_required', toolCallId, toolName: 'execute_command', args: { command: 'ls' } };
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

describe('approvalsFilePolicy', () => {
  let dir: string;
  let path: string;
  let policy: ApprovalsFilePolicy | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mc-approvals-'));
    path = join(dir, 'approvals.jsonl');
  });

  afterEach(async () => {
    policy?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('waits until the answer is appended, even when the file does not exist yet', async () => {
    policy = approvalsFilePolicy(path, { pollMs: 10 });
    let decided: string | undefined;
    const decision = Promise.resolve(policy.onToolApproval(approval('call-1'))).then(d => (decided = d));

    await new Promise(r => setTimeout(r, 60));
    expect(decided).toBeUndefined();

    await writeFile(path, line({ toolCallId: 'call-1', decision: 'approve' }));
    await expect(decision).resolves.toBe('approve');
  });

  it('matches answers to their tool call and takes an answer written before the request', async () => {
    await writeFile(path, line({ toolCallId: 'call-2', decision: 'deny' }));
    policy = approvalsFilePolicy(path, { pollMs: 10 });

    const first = policy.onToolApproval(approval('call-1'));
    const second = policy.onToolApproval(approval('call-2'));
    await expect(second).resolves.toBe('deny');

    await appendFile(path, line({ toolCallId: 'call-1', decision: 'approve' }));
    await expect(first).resolves.toBe('approve');
  });

  it('ignores malformed answers and unknown decisions instead of approving', async () => {
    policy = approvalsFilePolicy(path, { pollMs: 10 });
    let decided: string | undefined;
    const decision = Promise.resolve(policy.onToolApproval(approval('call-1'))).then(d => (decided = d));

    await writeFile(
      path,
      [
        'not json',
        line({ toolCallId: 'call-1', decision: 'yes' }),
        line({ toolCallId: 'call-1' }),
        line({ decision: 'approve' }),
        line(['call-1', 'approve']),
      ].join('\n'),
    );
    await new Promise(r => setTimeout(r, 60));
    expect(decided).toBeUndefined();

    await appendFile(path, line({ toolCallId: 'call-1', decision: 'deny' }));
    await expect(decision).resolves.toBe('deny');
  });

  it('keeps the first answer for a tool call', async () => {
    await writeFile(
      path,
      line({ toolCallId: 'call-1', decision: 'deny' }) + line({ toolCallId: 'call-1', decision: 'approve' }),
    );
    policy = approvalsFilePolicy(path, { pollMs: 10 });
    await expect(policy.onToolApproval(approval('call-1'))).resolves.toBe('deny');
  });

  it('asks again when a later tool call reuses an answered id', async () => {
    // Some providers number tool calls per message, so `call-1` can come back in a later turn.
    policy = approvalsFilePolicy(path, { pollMs: 10 });
    const first = policy.onToolApproval(approval('call-1'));
    await writeFile(path, line({ toolCallId: 'call-1', decision: 'approve' }));
    await expect(first).resolves.toBe('approve');

    let decided: string | undefined;
    const second = Promise.resolve(policy.onToolApproval(approval('call-1'))).then(d => (decided = d));
    await new Promise(r => setTimeout(r, 60));
    expect(decided).toBeUndefined();

    await appendFile(path, line({ toolCallId: 'call-1', decision: 'deny' }));
    await expect(second).resolves.toBe('deny');
  });

  it('reads an answer only once its line is terminated', async () => {
    policy = approvalsFilePolicy(path, { pollMs: 10 });
    let decided: string | undefined;
    const decision = Promise.resolve(policy.onToolApproval(approval('call-1'))).then(d => (decided = d));

    await writeFile(path, '{"toolCallId":"call-1","decis');
    await new Promise(r => setTimeout(r, 60));
    expect(decided).toBeUndefined();

    await appendFile(path, 'ion":"approve"}\n');
    await expect(decision).resolves.toBe('approve');
  });

  it('settles suspensions with the base policy', () => {
    policy = approvalsFilePolicy(path, { base: denyPolicy });
    expect(
      policy.onSuspension({
        type: 'tool_suspended',
        toolCallId: 'c',
        toolName: 'ask_user',
        args: {},
        suspendPayload: {},
      }),
    ).toEqual({ abort: true });
  });
});
