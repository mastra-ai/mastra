import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, waitForMutationsIdle } from '../../../../../../e2e/ui/render';
import { answerParkedApproval } from '../../../workspaces/services/user-sessions';
import { SESSION_ID, releaseSession, renderThread, stubPreparingSession } from './composer-session-test-fixture';

const agentControllerBaseUrl = `${TEST_BASE_URL}/api/agent-controller/code`;
const SIZE_SCHEMA = { type: 'object', properties: { size: { type: 'string' } }, required: ['size'] };
/** request_access's resume schema, `z.union([z.string(), z.array(z.string())])` as JSON Schema. */
const ACCESS_RESUME_SCHEMA = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };

/** A plain tool parked on a question, as core reports it: the schema arrives as JSON text. */
const plainSuspension = {
  type: 'tool_suspended' as const,
  toolCallId: 'call-size',
  toolName: 'pick_size',
  args: { question: 'Which size?' },
  suspendPayload: { question: 'Which size?' },
  resumeSchema: JSON.stringify(SIZE_SCHEMA),
};

/** A Code Mode program parked on its nested call: the payload names that call and carries its schema. */
const codeModeSuspension = {
  type: 'tool_suspended' as const,
  toolCallId: 'call-exec',
  toolName: 'execute',
  args: { code: 'const reply = await tools.askHuman({ question: "Which size?" });' },
  suspendPayload: {
    type: 'code-mode-suspended',
    checkpoint: 'ckpt-1',
    call: { key: 'k1', tool: 'askHuman' },
    suspendPayload: { question: 'Which size?' },
    toolCalls: [],
    resumeSchema: SIZE_SCHEMA,
  },
};

// A tool that is not ask_user, request_access or submit_plan says what answer it takes with a resume
// schema. Factory must ask through that schema and resume the call with the object it describes,
// not with a string the tool would reject and suspend on again.
describe('a suspended tool with a resume schema', () => {
  it('sends the reviewed proposal alongside the tool call when answering through the parked endpoint', async () => {
    const capture = vi.fn();
    server.use(
      http.post(`${TEST_BASE_URL}/web/user-sessions/:sessionId/parked-approval`, async ({ request }) => {
        capture(await request.json());
        return HttpResponse.json({ answered: 'approve' });
      }),
    );
    const proposalId = 'abc1101a-da93-4c1c-9a54-2502810bf429';
    await answerParkedApproval(TEST_BASE_URL, SESSION_ID, 'approve', 'call-rewrite', proposalId);
    expect(capture).toHaveBeenCalledExactlyOnceWith({ toolCallId: 'call-rewrite', decision: 'approve', proposalId });
  });

  it('submits the exact proposal shown on a branch rewrite prompt', async () => {
    const capture = vi.fn();
    server.use(
      http.get(`${TEST_BASE_URL}/web/voice/settings`, () => HttpResponse.json({ enabled: false })),
      http.get(`${TEST_BASE_URL}/web/config/providers/mastra/credits`, () => HttpResponse.json({ enabled: false })),
      http.post(`${agentControllerBaseUrl}/sessions/:resourceId/tool-suspension`, async ({ request }) => {
        capture(await request.json());
        return HttpResponse.json({ ok: true });
      }),
    );
    const session = stubPreparingSession({ materialized: true, autoAgentEnd: false });
    const user = userEvent.setup();
    const { client } = renderThread();
    await releaseSession(session.finishWorkspace, client);

    const id = 'abc1101a-da93-4c1c-9a54-2502810bf429';
    const toolName = 'source_control_rewrite_branch';
    const toolCallId = 'call-rewrite';
    const args = { expectedHead: 'a'.repeat(40), commit: 'b'.repeat(40) };
    const resumeSchema = {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['approved', 'rejected'] },
        proposalId: { type: 'string', const: id },
        feedback: { type: 'string' },
      },
      required: ['action', 'proposalId'],
      additionalProperties: false,
    };
    await act(async () => {
      await session.emit({
        type: 'tool_suspended',
        toolName,
        toolCallId,
        args,
        suspendPayload: {
          toolId: toolName,
          id,
          ...args,
          branch: 'factory/app',
          repository: 'acme/app',
          changeRequestId: '17',
          reason: 'Replace the published branch?',
          resumeSchema,
        },
        resumeSchema: JSON.stringify({
          ...resumeSchema,
          properties: { ...resumeSchema.properties, proposalId: { type: 'string', format: 'uuid' } },
        }),
      });
    });
    const form = within(await screen.findByRole('region', { name: `Answer ${toolName}` }));
    expect(form.getByTestId('tool-resume-payload').textContent).toContain(id);
    await user.click(form.getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: /^approved$/i }));
    await user.click(form.getByRole('button', { name: 'Resume' }));
    await waitForMutationsIdle(client);
    expect(capture).toHaveBeenCalledExactlyOnceWith({
      toolCallId,
      resumeData: expect.objectContaining({ action: 'approved', proposalId: id }),
    });
  });

  it.each([
    ['a plain tool', plainSuspension, 'pick_size', false],
    ['a plain tool whose row is on screen', plainSuspension, 'pick_size', true],
    ['a Code Mode nested call', codeModeSuspension, 'askHuman', false],
    ['a Code Mode nested call whose row is on screen', codeModeSuspension, 'askHuman', true],
  ])('%s asks through a form and resumes the call with an object', async (_name, suspension, askingTool, hasRow) => {
    const captureToolResume = vi.fn();
    server.use(
      http.post(`${agentControllerBaseUrl}/sessions/:resourceId/tool-suspension`, async ({ request, params }) => {
        captureToolResume(params.resourceId, await request.json());
        return HttpResponse.json({ ok: true });
      }),
    );
    const sessionFixture = stubPreparingSession({ materialized: true, autoAgentEnd: false });
    const user = userEvent.setup();
    const { client: queryClient } = renderThread();
    await releaseSession(sessionFixture.finishWorkspace, queryClient);

    await act(async () => {
      const { toolCallId, toolName, args } = suspension;
      if (hasRow) {
        await sessionFixture.emit({
          type: 'message_start',
          message: {
            id: 'message-ask',
            role: 'assistant',
            createdAt: new Date('2026-12-04T09:00:00Z'),
            content: {
              format: 2,
              parts: [{ type: 'tool-invocation', toolInvocation: { state: 'call', toolCallId, toolName, args } }],
            },
          },
        });
        await sessionFixture.emit({ type: 'tool_start', toolCallId, toolName, args });
      }
      await sessionFixture.emit(suspension);
      if (hasRow) await sessionFixture.emit({ type: 'message_end', id: 'message-ask' });
    });

    const form = await screen.findByRole('region', { name: `Answer ${askingTool}` });
    expect(within(form).getByTestId('tool-resume-payload').textContent).toContain('Which size?');
    // The schema is for the form, not part of the question.
    expect(within(form).getByTestId('tool-resume-payload').textContent).not.toContain('properties');
    expect(screen.queryByRole('button', { name: 'Submit answer' })).toBeNull();

    await user.type(within(form).getByRole('textbox', { name: /size/i }), 'L');
    await user.click(within(form).getByRole('button', { name: 'Resume' }));
    await waitForMutationsIdle(queryClient);

    await waitFor(() =>
      expect(captureToolResume).toHaveBeenCalledExactlyOnceWith(SESSION_ID, {
        toolCallId: suspension.toolCallId,
        resumeData: { size: 'L' },
      }),
    );
    expect(sessionFixture.posted).toEqual([]);
  });

  it('resumes the call with a value that is not an object when the schema asks for one', async () => {
    const captureToolResume = vi.fn();
    server.use(
      http.post(`${agentControllerBaseUrl}/sessions/:resourceId/tool-suspension`, async ({ request, params }) => {
        captureToolResume(params.resourceId, await request.json());
        return HttpResponse.json({ ok: true });
      }),
    );
    const sessionFixture = stubPreparingSession({ materialized: true, autoAgentEnd: false });
    const user = userEvent.setup();
    const { client: queryClient } = renderThread();
    await releaseSession(sessionFixture.finishWorkspace, queryClient);

    await act(async () => {
      await sessionFixture.emit({
        ...plainSuspension,
        suspendPayload: { question: 'How many?' },
        resumeSchema: JSON.stringify({ type: 'number' }),
      });
    });

    const form = await screen.findByRole('region', { name: 'Answer pick_size' });
    await user.type(within(form).getByRole('spinbutton'), '3');
    await user.click(within(form).getByRole('button', { name: 'Resume' }));
    await waitForMutationsIdle(queryClient);

    await waitFor(() =>
      expect(captureToolResume).toHaveBeenCalledExactlyOnceWith(SESSION_ID, {
        toolCallId: plainSuspension.toolCallId,
        resumeData: 3,
      }),
    );
  });

  // ask_user has its own card whatever schema it declares, also when a Code Mode program calls it: the
  // pending suspension names the outer `execute` call, so the card must read the nested call's payload.
  it.each([
    ['as a standalone suspension', false],
    ['under the program row', true],
  ])(
    "asks a Code Mode nested ask_user through ask_user's own card %s and resumes the program with the answer",
    async (_name, hasRow) => {
      const captureToolResume = vi.fn();
      server.use(
        http.post(`${agentControllerBaseUrl}/sessions/:resourceId/tool-suspension`, async ({ request, params }) => {
          captureToolResume(params.resourceId, await request.json());
          return HttpResponse.json({ ok: true });
        }),
      );
      const sessionFixture = stubPreparingSession({ materialized: true, autoAgentEnd: false });
      const user = userEvent.setup();
      const { client: queryClient } = renderThread();
      await releaseSession(sessionFixture.finishWorkspace, queryClient);

      const toolCallId = 'call-exec';
      const args = { code: 'const team = await tools.ask_user({ question: "Which team should own COR-1683?" });' };
      await act(async () => {
        if (hasRow) {
          await sessionFixture.emit({
            type: 'message_start',
            message: {
              id: 'message-exec',
              role: 'assistant',
              createdAt: new Date('2026-12-04T09:00:00Z'),
              content: {
                format: 2,
                parts: [
                  { type: 'tool-invocation', toolInvocation: { state: 'call', toolCallId, toolName: 'execute', args } },
                ],
              },
            },
          });
          await sessionFixture.emit({ type: 'tool_start', toolCallId, toolName: 'execute', args });
        }
        await sessionFixture.emit({
          type: 'tool_suspended',
          toolCallId,
          toolName: 'execute',
          args,
          suspendPayload: {
            type: 'code-mode-suspended',
            checkpoint: 'ckpt-1',
            call: { key: 'k2', tool: 'ask_user' },
            suspendPayload: {
              question: 'Which team should own COR-1683?',
              options: [{ label: 'Platform' }, { label: 'Growth' }],
            },
            toolCalls: [
              { key: 'k1', tool: 'linear.get_issue', status: 'success', input: { id: 'COR-1683' }, durationMs: 12 },
            ],
            resumeSchema: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
          },
        });
        if (hasRow) await sessionFixture.emit({ type: 'message_end', id: 'message-exec' });
      });

      expect(await screen.findByText('Which team should own COR-1683?')).toBeInTheDocument();
      expect(screen.getByRole('radio', { name: /Growth/ })).toBeInTheDocument();
      expect(screen.queryByRole('region', { name: /^Answer / })).toBeNull();

      if (hasRow) {
        // The program's row stays, listing the call it made and the one it is parked on.
        await user.click(screen.getByRole('button', { name: /execute/i }));
        const rows = within(await screen.findByTestId('code-mode-calls')).getAllByTestId('code-mode-call');
        expect(
          rows.map(row => [
            row.textContent?.match(/^(linear\.get_issue|ask_user)/)?.[0],
            row.getAttribute('data-call-status'),
          ]),
        ).toEqual([
          ['linear.get_issue', 'success'],
          ['ask_user', 'suspended'],
        ]);
      }

      // A single-select answer is sent as soon as the operator picks it.
      await user.click(screen.getByRole('radio', { name: /Platform/ }));
      await waitForMutationsIdle(queryClient);
      await waitFor(() =>
        expect(captureToolResume).toHaveBeenCalledExactlyOnceWith(SESSION_ID, { toolCallId, resumeData: 'Platform' }),
      );
    },
  );

  it('asks a Code Mode nested ask_user whose question was capped through its schema and resumes the program', async () => {
    const captureToolResume = vi.fn();
    server.use(
      http.post(`${agentControllerBaseUrl}/sessions/:resourceId/tool-suspension`, async ({ request, params }) => {
        captureToolResume(params.resourceId, await request.json());
        return HttpResponse.json({ ok: true });
      }),
    );
    const sessionFixture = stubPreparingSession({ materialized: true, autoAgentEnd: false });
    const user = userEvent.setup();
    const { client: queryClient } = renderThread();
    await releaseSession(sessionFixture.finishWorkspace, queryClient);

    await act(async () => {
      await sessionFixture.emit({
        ...codeModeSuspension,
        suspendPayload: {
          ...codeModeSuspension.suspendPayload,
          call: { key: 'k1', tool: 'ask_user' },
          // Code Mode caps a large suspend payload to a truncated JSON string.
          suspendPayload: '{"question":"Which team should own COR-1683?","options":[{"label":"Platform"},…',
          resumeSchema: { type: 'string' },
        },
      });
    });

    const form = await screen.findByRole('region', { name: 'Answer ask_user' });
    await user.type(within(form).getByRole('textbox', { name: /input/i }), 'Platform');
    await user.click(within(form).getByRole('button', { name: 'Resume' }));
    await waitForMutationsIdle(queryClient);

    await waitFor(() =>
      expect(captureToolResume).toHaveBeenCalledExactlyOnceWith(SESSION_ID, {
        toolCallId: codeModeSuspension.toolCallId,
        resumeData: 'Platform',
      }),
    );
  });

  it('shows one program row and the access card for a Code Mode nested request_access', async () => {
    const sessionFixture = stubPreparingSession({ materialized: true, autoAgentEnd: false });
    const { client: queryClient } = renderThread();
    await releaseSession(sessionFixture.finishWorkspace, queryClient);

    const { toolCallId, args } = codeModeSuspension;
    await act(async () => {
      await sessionFixture.emit({
        type: 'message_start',
        message: {
          id: 'message-exec',
          role: 'assistant',
          createdAt: new Date('2026-12-04T09:00:00Z'),
          content: {
            format: 2,
            parts: [
              { type: 'tool-invocation', toolInvocation: { state: 'call', toolCallId, toolName: 'execute', args } },
            ],
          },
        },
      });
      await sessionFixture.emit({ type: 'tool_start', toolCallId, toolName: 'execute', args });
      await sessionFixture.emit({
        ...codeModeSuspension,
        suspendPayload: {
          ...codeModeSuspension.suspendPayload,
          call: { key: 'k1', tool: 'request_access' },
          // What request_access suspends with.
          suspendPayload: { kind: 'sandbox_access_request', path: '/repo/secrets', reason: 'Read the deploy key' },
          resumeSchema: ACCESS_RESUME_SCHEMA,
        },
      });
      await sessionFixture.emit({ type: 'message_end', id: 'message-exec' });
    });

    expect(await screen.findByRole('button', { name: 'Allow access to /repo/secrets' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /execute/i })).toHaveLength(1);
    expect(screen.queryByRole('region', { name: /^Answer / })).toBeNull();
  });

  it("can't grant access for a Code Mode nested request_access whose path was capped, only deny it", async () => {
    const captureToolResume = vi.fn();
    server.use(
      http.post(`${agentControllerBaseUrl}/sessions/:resourceId/tool-suspension`, async ({ request, params }) => {
        captureToolResume(params.resourceId, await request.json());
        return HttpResponse.json({ ok: true });
      }),
    );
    const sessionFixture = stubPreparingSession({ materialized: true, autoAgentEnd: false });
    const user = userEvent.setup();
    const { client: queryClient } = renderThread();
    await releaseSession(sessionFixture.finishWorkspace, queryClient);

    await act(async () => {
      await sessionFixture.emit({
        ...codeModeSuspension,
        suspendPayload: {
          ...codeModeSuspension.suspendPayload,
          call: { key: 'k1', tool: 'request_access' },
          // Code Mode caps a large suspend payload to a truncated JSON string.
          suspendPayload: '{"kind":"sandbox_access_request","path":"/repo/sec…',
          resumeSchema: ACCESS_RESUME_SCHEMA,
        },
      });
    });

    const card = await screen.findByRole('group', { name: 'Access request' });
    expect(within(card).getByText("Access requested to a path that can't be shown")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Allow access/ })).toBeNull();
    // No free-text form either: request_access grants access for any answer starting with "y".
    expect(screen.queryByRole('region', { name: /^Answer / })).toBeNull();

    await user.click(within(card).getByRole('button', { name: 'Deny access to the requested path' }));
    await waitForMutationsIdle(queryClient);
    await waitFor(() =>
      expect(captureToolResume).toHaveBeenCalledExactlyOnceWith(SESSION_ID, {
        toolCallId: codeModeSuspension.toolCallId,
        resumeData: 'No',
      }),
    );
  });

  it('keeps the question card for a tool without a schema', async () => {
    const sessionFixture = stubPreparingSession({ materialized: true, autoAgentEnd: false });
    const { client: queryClient } = renderThread();
    await releaseSession(sessionFixture.finishWorkspace, queryClient);

    await act(async () => {
      const { resumeSchema: _schema, ...withoutSchema } = plainSuspension;
      await sessionFixture.emit(withoutSchema);
    });

    expect(await screen.findByText('Which size?')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Answer pick_size' })).toBeNull();
  });
});
