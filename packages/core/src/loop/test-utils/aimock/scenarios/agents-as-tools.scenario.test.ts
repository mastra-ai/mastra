import { createOpenAI } from '@ai-sdk/openai-v5';
import { stepCountIs } from '@internal/ai-sdk-v5';
import { it, expect } from 'vitest';
import { Agent } from '../../../../agent';
import { runLoopScenario, useLoopScenarioAimock, describeForAllEngines } from '../aimock-scenario';
import { SCENARIO_MODEL_ID } from '../types';

/**
 * Concept: agents as tools (supervisor / subagent delegation).
 *
 * A subagent registered via `agents: { writer }` becomes a tool named
 * `agent-writer`. The supervisor calls it like any tool; the subagent runs its
 * own agentic loop and its text result is plumbed back as the tool result for
 * the supervisor's next turn. This pins the delegation contract end-to-end.
 */
describeForAllEngines('AIMock loop scenario: agents as tools', engine => {
  const getMock = useLoopScenarioAimock();

  it('delegates to a subagent and feeds its result back to the supervisor', async () => {
    const mock = getMock();

    // The subagent shares the same AIMock-backed provider as the supervisor.
    const openai = createOpenAI({
      apiKey: 'aimock-test-key',
      baseURL: `${mock.url.replace(/\/+$/, '')}/v1`,
    });

    const writer = new Agent({
      id: 'writer',
      name: 'Writer',
      description: 'Drafts written content',
      instructions: 'You are a skilled writer subagent.',
      model: openai(SCENARIO_MODEL_ID),
    });

    const { output, requests } = await runLoopScenario({
      engine,
      llm: mock,
      prompt: 'Ask the writer to draft a tagline.',
      agents: { writer },
      stopWhen: stepCountIs(5),
      fixtures: llm => {
        // Supervisor turn 1: delegate to the writer subagent. No tool result yet.
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          {
            toolCalls: [
              {
                id: 'call_writer',
                name: 'agent-writer',
                arguments: { prompt: 'Draft a tagline for a coffee shop.' },
              },
            ],
          },
        );
        // Subagent's own loop turn: the writer drafts the tagline. Matched by the
        // delegated prompt content.
        llm.onMessage(/coffee shop/i, { content: 'Brewed fresh, served warm.' });
        // Supervisor turn 2: the subagent result comes back as a tool result;
        // the supervisor wraps up.
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_writer', hasToolResult: true },
          { content: 'The writer suggested: Brewed fresh, served warm.' },
        );
      },
    });

    // The supervisor produced its final answer incorporating the subagent output.
    const text = await output.text;
    expect(text).toContain('Brewed fresh, served warm.');

    // The subagent tool result was plumbed back to the supervisor, keyed to the
    // original delegation call id.
    const supervisorFinalTurn = requests.at(-1)?.body?.messages ?? [];
    const toolMessage = supervisorFinalTurn.find(message => (message as { role?: string }).role === 'tool') as
      | { tool_call_id?: string; content?: unknown }
      | undefined;
    expect(toolMessage?.tool_call_id).toBe('call_writer');
    expect(JSON.stringify(toolMessage?.content)).toContain('Brewed fresh, served warm.');

    // At least 3 requests reached AIMock: supervisor delegate, subagent draft,
    // supervisor finalize.
    expect(requests.length).toBeGreaterThanOrEqual(3);
  });

  // Regression: https://github.com/mastra-ai/mastra/issues/33088
  // beforeToolCall `{ proceed: false, output }` on a sub-agent tool blocked
  // execution, but an object refusal without `text` was mapped to empty model
  // text (`output.text ?? ''`). The model must see the refusal, not ''.
  // Refusals that carry delegation metadata (ref, thread ids) but no `text`
  // must not be mistaken for a sub-agent result either.
  it.each([
    ['a plain object refusal', {}],
    ['a refusal carrying delegation metadata', { ref: '', subAgentThreadId: 'thread-1' }],
  ])('keeps %s visible to the supervisor model (#33088)', async (_label, metadata) => {
    const mock = getMock();
    const openai = createOpenAI({
      apiKey: 'aimock-test-key',
      baseURL: `${mock.url.replace(/\/+$/, '')}/v1`,
    });
    const writer = new Agent({
      id: 'writer',
      name: 'Writer',
      description: 'Drafts written content',
      instructions: 'You are a skilled writer subagent.',
      model: openai(SCENARIO_MODEL_ID),
    });
    const refusal = {
      blocked: true,
      reason: 'not allowed to delegate to the writer',
      ...metadata,
    };

    const { requests } = await runLoopScenario({
      engine,
      llm: mock,
      prompt: 'Ask the writer to draft a tagline.',
      agents: { writer },
      stopWhen: stepCountIs(5),
      hooks: {
        beforeToolCall: ({ toolName }) => {
          if (toolName === 'agent-writer') {
            return { proceed: false, output: refusal };
          }
        },
      },
      fixtures: llm => {
        llm.on(
          { endpoint: 'chat', hasToolResult: false },
          {
            toolCalls: [
              {
                id: 'call_writer',
                name: 'agent-writer',
                arguments: { prompt: 'Draft a tagline for a coffee shop.' },
              },
            ],
          },
        );
        // Would run if the hook failed to skip the sub-agent. Must not match.
        llm.onMessage(/coffee shop/i, { content: 'Brewed fresh, served warm.' });
        llm.on(
          { endpoint: 'chat', toolCallId: 'call_writer', hasToolResult: true },
          { content: 'Delegation was blocked.' },
        );
      },
    });

    // Supervisor delegate + supervisor finalize. The sub-agent loop never ran.
    expect(requests).toHaveLength(2);
    const supervisorFinalTurn = requests.at(-1)?.body?.messages ?? [];
    const toolMessage = supervisorFinalTurn.find(message => (message as { role?: string }).role === 'tool') as
      | { tool_call_id?: string; content?: unknown }
      | undefined;
    expect(toolMessage?.tool_call_id).toBe('call_writer');
    const modelVisible =
      typeof toolMessage?.content === 'string' ? toolMessage.content : JSON.stringify(toolMessage?.content);
    expect(modelVisible).toContain('not allowed to delegate to the writer');
    expect(modelVisible).toContain('blocked');
    expect(modelVisible).not.toBe('');
    expect(modelVisible).not.toContain('Brewed fresh, served warm.');
  });
});
