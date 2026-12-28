import { describe, expect, it } from 'vitest';

import type { MessageMetadata } from '../../messages/message-metadata';
import type { ToolPartFields } from '../../messages/renderers/tool-part';
import { badgeStatus, isHiddenTool, ownSuspendPayload, toolCardKind, toolInteraction } from '../tool-card-kind';
import { WORKSPACE_TOOLS } from '../workspace-tool-constants';

const fields = (toolName: string, extra: Partial<ToolPartFields> = {}): ToolPartFields => ({
  toolName,
  toolCallId: 'call-1',
  input: {},
  output: undefined,
  ...extra,
});

const network = (from: string): MessageMetadata => ({ mode: 'network', from });

const approval = (toolCallId: string) => ({ toolCallId, toolName: 'view', args: {} });

describe('isHiddenTool', () => {
  it('hides task tools and working memory updates, not regular tools', () => {
    for (const name of ['task_write', 'task_update', 'task_complete', 'task_check', 'updateWorkingMemory']) {
      expect(isHiddenTool(name)).toBe(true);
    }
    expect(isHiddenTool('view')).toBe(false);
  });
});

describe('toolCardKind', () => {
  describe('when the tool draws nothing on its own', () => {
    it('marks the observation marker', () => {
      expect(toolCardKind(fields('mastra-memory-om-observation'), {})).toBe('observation');
    });

    it('hides working memory updates and task tools', () => {
      expect(toolCardKind(fields('updateWorkingMemory'), {})).toBe('hidden');
      expect(toolCardKind(fields('task_write'), {})).toBe('hidden');
    });
  });

  describe('when the tool waits on the reader', () => {
    it('keeps a question as ask_user even once answered', () => {
      expect(toolCardKind(fields('ask_user', { output: { answer: 'yes' } }), {})).toBe('ask_user');
    });

    it('detects a settled request_connection call as a connect prompt, and leaves a running one plain', () => {
      const payload = { type: 'connect-prompt', providers: [] };
      expect(toolCardKind(fields('request_connection', { output: payload }), {})).toBe('connect_prompt');
      // No output yet (still running) or an unexpected shape: fall back to the plain badge.
      expect(toolCardKind(fields('request_connection'), {})).toBe('plain');
      expect(toolCardKind(fields('request_connection', { output: 'oops' }), {})).toBe('plain');
    });

    it('detects a request_connection call paused on its connect prompt', () => {
      const metadata: MessageMetadata = {
        suspendedTools: { 'call-1': { suspendPayload: { type: 'connect-prompt', providers: [] } } },
      };
      expect(toolCardKind(fields('request_connection'), { metadata })).toBe('connect_prompt');
    });

    it('draws the credential form only while its own request_credential call is paused', () => {
      const suspended = (toolCallId: string): MessageMetadata => ({
        suspendedTools: {
          request_credential: {
            toolCallId,
            suspendPayload: {
              type: 'vault_credential_request',
              ticket: 'ticket-1',
              label: 'Acme login',
              hosts: ['api.acme.com'],
              fields: [{ name: 'token', secret: true }],
              expiresAt: '2026-12-21T00:10:00.000Z',
            },
          },
        },
      });
      const call = fields('request_credential');
      expect(toolCardKind(call, { metadata: suspended('call-1') })).toBe('credential_request');
      expect(toolCardKind(call, { metadata: suspended('call-2') })).toBe('plain');
      expect(toolCardKind({ ...call, state: 'output-available' }, { metadata: suspended('call-1') })).toBe('plain');
    });

    it('detects submit_plan by tool name', () => {
      expect(toolCardKind(fields('submit_plan'), {})).toBe('submit_plan');
    });

    it('detects submit_plan from the suspend payload of an aliased tool', () => {
      const metadata: MessageMetadata = {
        suspendedTools: { 'call-1': { suspendPayload: { toolId: 'submit_plan' } } },
      };
      expect(toolCardKind(fields('plan'), { metadata })).toBe('submit_plan');
    });

    it('detects submit_plan from the output of an aliased tool', () => {
      expect(toolCardKind(fields('plan', { output: { toolId: 'submit_plan' } }), {})).toBe('submit_plan');
    });
  });

  describe('when the call delegates to another runtime', () => {
    it('flags a background task from its output text', () => {
      expect(toolCardKind(fields('run', { output: 'Started Background Task #3' }), {})).toBe('background');
    });

    it('detects an agent by name prefix or network origin', () => {
      expect(toolCardKind(fields('agent-writer'), {})).toBe('agent');
      expect(toolCardKind(fields('writer'), { metadata: network('AGENT') })).toBe('agent');
    });

    it('detects a workflow by name prefix or network origin', () => {
      expect(toolCardKind(fields('workflow-deploy'), {})).toBe('workflow');
      expect(toolCardKind(fields('deploy'), { metadata: network('WORKFLOW') })).toBe('workflow');
    });
  });

  describe('when the call is a workspace tool', () => {
    it('draws list_files as a file tree', () => {
      expect(toolCardKind(fields(WORKSPACE_TOOLS.FILESYSTEM.LIST_FILES), {})).toBe('file_tree');
    });

    it('draws the three sandbox tools as sandbox', () => {
      for (const name of Object.values(WORKSPACE_TOOLS.SANDBOX)) {
        expect(toolCardKind(fields(name), {})).toBe('sandbox');
      }
    });
  });

  describe('when the call is recognised by shape or registry', () => {
    it('draws a Code Mode program', () => {
      expect(toolCardKind(fields('run', { input: { code: 'return 1;' } }), {})).toBe('code_mode');
    });

    it('draws an MCP app result when the tool is a registered app', () => {
      expect(toolCardKind(fields('app'), { mcpAppTools: { app: {} } })).toBe('mcp_app');
    });

    it('falls back to plain', () => {
      expect(toolCardKind(fields('view'), {})).toBe('plain');
    });
  });
});

describe('badgeStatus', () => {
  const call = (state: string, toolName = 'view') => ({ toolName, toolCallId: 'call-1', state });
  const exit = (exitCode: number, killed?: boolean) => [
    { type: 'data', name: 'sandbox-exit', data: { exitCode, success: exitCode === 0, killed, toolCallId: 'call-1' } },
  ];

  it('reports an error state regardless of the run', () => {
    expect(badgeStatus(call('output-error'), undefined, true)).toBe('error');
  });

  it('reads settled calls and stale history as idle', () => {
    expect(badgeStatus(call('output-available'), undefined, true)).toBe('idle');
    expect(badgeStatus(call('result'), undefined, true)).toBe('idle');
    expect(badgeStatus(call('input-available'), undefined, false)).toBe('idle');
  });

  it('reads an unsettled call carried by a live run as running', () => {
    expect(badgeStatus(call('input-available'), undefined, true)).toBe('running');
  });

  describe('when a command reports its exit', () => {
    const command = WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND;

    it('reads a non-zero exit as failed, even though the call returned normally', () => {
      expect(badgeStatus(call('output-available', command), exit(1), false)).toBe('error');
    });

    it('keeps a clean exit, and the process another tool killed, successful', () => {
      expect(badgeStatus(call('output-available', command), exit(0), false)).toBe('idle');
      expect(badgeStatus(call('output-available', WORKSPACE_TOOLS.SANDBOX.KILL_PROCESS), exit(137, true), false)).toBe(
        'idle',
      );
    });
  });
});

describe('toolInteraction', () => {
  describe('when metadata keys by tool name', () => {
    it('returns the approval and suspension for that name', () => {
      const metadata: MessageMetadata = {
        requireApprovalMetadata: { view: approval('call-1') },
        suspendedTools: { view: { suspendPayload: { q: 1 } } },
      };
      expect(toolInteraction(metadata, 'view', 'call-1')).toEqual({
        approval: approval('call-1'),
        suspended: { suspendPayload: { q: 1 } },
      });
    });
  });

  describe('when metadata keys by call id', () => {
    it('falls back to the call id', () => {
      const metadata: MessageMetadata = {
        requireApprovalMetadata: { 'call-1': approval('call-1') },
        suspendedTools: { 'call-1': { suspendPayload: {} } },
      };
      expect(toolInteraction(metadata, 'view', 'call-1')).toEqual({
        approval: approval('call-1'),
        suspended: { suspendPayload: {} },
      });
    });
  });

  describe('when a same-name approval belongs to a different call', () => {
    it('does not offer that approval on this card', () => {
      expect(
        toolInteraction({ requireApprovalMetadata: { view: approval('other-call') } }, 'view', 'call-1').approval,
      ).toBeUndefined();
    });
  });

  describe('when an ID entry and a legacy name entry coexist', () => {
    it('selects this call rather than the same-named call', () => {
      expect(
        toolInteraction(
          {
            requireApprovalMetadata: {
              view: approval('other-call'),
              'call-1': approval('call-1'),
            },
          },
          'view',
          'call-1',
        ).approval,
      ).toEqual(approval('call-1'));
    });
  });

  describe('when legacy delegation metadata is keyed by its inner tool name', () => {
    it('finds the owning delegation by its approval ID', () => {
      expect(
        toolInteraction({ requireApprovalMetadata: { view: approval('outer-call') } }, 'agent-child', 'outer-call')
          .approval,
      ).toEqual(approval('outer-call'));
    });
  });

  describe('when network metadata keys approvals by tool name', () => {
    it('accepts an approval belonging to this call', () => {
      expect(
        toolInteraction({ mode: 'network', requireApprovalMetadata: { view: approval('call-1') } }, 'view', 'call-1')
          .approval,
      ).toEqual(approval('call-1'));
    });

    it('ignores an approval belonging to another call', () => {
      expect(
        toolInteraction(
          { mode: 'network', requireApprovalMetadata: { view: approval('other-call') } },
          'view',
          'call-1',
        ).approval,
      ).toBeUndefined();
    });

    it('falls back to the call ID when the name entry belongs to another call', () => {
      expect(
        toolInteraction(
          {
            mode: 'network',
            requireApprovalMetadata: { view: approval('other-call'), 'call-1': approval('call-1') },
          },
          'view',
          'call-1',
        ).approval,
      ).toEqual(approval('call-1'));
    });
  });

  describe('when there is no metadata', () => {
    it('returns nothing', () => {
      expect(toolInteraction(undefined, 'view', 'call-1')).toEqual({ approval: undefined, suspended: undefined });
    });
  });
});

describe('ownSuspendPayload', () => {
  it("returns this call's suspend payload", () => {
    expect(ownSuspendPayload({ toolCallId: 'call-1', suspendPayload: { a: 1 } }, 'call-1')).toEqual({ a: 1 });
    expect(ownSuspendPayload({ suspendPayload: { a: 1 } }, 'call-1')).toEqual({ a: 1 });
  });

  it("ignores another call's suspension saved under the same tool name", () => {
    expect(ownSuspendPayload({ toolCallId: 'call-0', suspendPayload: { a: 1 } }, 'call-1')).toBeUndefined();
    expect(ownSuspendPayload(undefined, 'call-1')).toBeUndefined();
  });
});
