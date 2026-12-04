import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { TEST_BASE_URL, waitForMutationsIdle } from '../../../../../../e2e/ui/render';
import { SESSION_ID, releaseSession, renderThread, stubPreparingSession } from './composer-session-test-fixture';

const agentControllerBaseUrl = `${TEST_BASE_URL}/api/agent-controller/code`;
const SIZE_SCHEMA = { type: 'object', properties: { size: { type: 'string' } }, required: ['size'] };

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
