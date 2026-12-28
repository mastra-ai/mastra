/**
 * A resolution policy that waits for tool approvals answered from another process.
 *
 * The run emits each `tool_approval_required` event as usual (e.g. on the JSONL stream). Whoever
 * watches that stream answers by appending one JSON line per decision to the answers file:
 *
 *   {"toolCallId":"call-1","decision":"approve"}
 *
 * The tool stays parked until its line appears. Only `"approve"` approves; `"deny"` declines;
 * any other line is ignored, so a malformed answer never runs a tool. Each line answers one request,
 * so a tool call id the run reuses later waits for a new line. Suspensions are settled by
 * the base policy.
 */
import { open } from 'node:fs/promises';

import type { AgentControllerEvent } from '@mastra/core/agent-controller';

import { autoApprovePolicy } from './policy.js';
import type { ResolutionPolicy, ToolApprovalDecision } from './types.js';

export interface ApprovalsFilePolicy extends ResolutionPolicy {
  /** Stop watching the file. Approvals still waiting never settle. */
  close(): void;
}

export interface ApprovalsFilePolicyOptions {
  /** Settles suspensions. Defaults to {@link autoApprovePolicy}. */
  base?: ResolutionPolicy;
  /** How often to read the file while an approval is waiting. Defaults to 250ms. */
  pollMs?: number;
}

export function approvalsFilePolicy(path: string, options: ApprovalsFilePolicyOptions = {}): ApprovalsFilePolicy {
  const base = options.base ?? autoApprovePolicy;
  const pollMs = options.pollMs ?? 250;
  const answers = new Map<string, ToolApprovalDecision>();
  const waiting = new Map<string, (decision: ToolApprovalDecision) => void>();
  let offset = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let reading = false;
  let closed = false;

  function settle(): void {
    for (const [toolCallId, resolve] of waiting) {
      const answer = answers.get(toolCallId);
      if (!answer) continue;
      // An answer settles one request: a later call reusing the id waits for its own line.
      answers.delete(toolCallId);
      waiting.delete(toolCallId);
      resolve(answer);
    }
    if (waiting.size === 0 && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  async function read(): Promise<void> {
    if (reading || closed) return;
    reading = true;
    try {
      const file = await open(path, 'r').catch(() => undefined);
      if (!file) return;
      try {
        const { size } = await file.stat();
        if (size <= offset) return;
        const chunk = Buffer.alloc(size - offset);
        const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
        const end = chunk.lastIndexOf(0x0a, bytesRead - 1);
        // Leave an unterminated last line for the next read.
        if (end < 0) return;
        offset += end + 1;
        for (const line of chunk.subarray(0, end).toString('utf8').split('\n')) {
          const answer = parseAnswer(line);
          if (answer && !answers.has(answer.toolCallId)) answers.set(answer.toolCallId, answer.decision);
        }
      } finally {
        await file.close();
      }
    } finally {
      reading = false;
    }
    settle();
  }

  return {
    onToolApproval(event: Extract<AgentControllerEvent, { type: 'tool_approval_required' }>) {
      return new Promise<ToolApprovalDecision>(resolve => {
        waiting.set(event.toolCallId, resolve);
        if (closed) return;
        timer ??= setInterval(() => void read(), pollMs);
        void read();
      });
    },
    onSuspension: event => base.onSuspension(event),
    close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

function parseAnswer(line: string): { toolCallId: string; decision: ToolApprovalDecision } | undefined {
  if (!line.trim()) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { toolCallId, decision } = value as Record<string, unknown>;
  if (typeof toolCallId !== 'string' || !toolCallId) return undefined;
  if (decision !== 'approve' && decision !== 'deny') return undefined;
  return { toolCallId, decision };
}
