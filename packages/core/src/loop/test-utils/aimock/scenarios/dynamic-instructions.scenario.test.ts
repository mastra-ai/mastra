import type { JournalEntry } from '@copilotkit/aimock';
import { it, expect } from 'vitest';
import { RequestContext } from '../../../../request-context';
import { createSharedAgent, runLoopScenario, useLoopScenarioAimock, describeForAllEngines } from '../aimock-scenario';

/**
 * Concept: dynamic configuration (instructions resolved from request context).
 *
 * Instructions may be a function `({ requestContext }) => string`. The resolved
 * string must land in the system prompt of the outgoing model request, so the
 * same agent can be re-targeted per request. This pins that resolution path
 * end-to-end through the loop.
 */
describeForAllEngines(
  'AIMock loop scenario: dynamic instructions',
  engine => {
    const getMock = useLoopScenarioAimock();

    function systemPromptOf(request: JournalEntry): string {
      const messages = request.body?.messages ?? [];
      const system = messages.filter(message => (message as { role?: string }).role === 'system');
      return JSON.stringify(system);
    }

    it('resolves instructions from request context into the request system prompt', async () => {
      const requestContext = new RequestContext();
      requestContext.set('userTier', 'enterprise');

      const { requests } = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Hello.',
        requestContext,
        instructions: ({ requestContext: ctx }) =>
          `You are serving a ${ctx.get('userTier')} customer. Be extra thorough.`,
        fixtures: llm => {
          llm.onMessage(/.*/, { content: 'Acknowledged.' });
        },
      });

      expect(requests).toHaveLength(1);
      const systemPrompt = systemPromptOf(requests[0]!);
      expect(systemPrompt).toContain('enterprise customer');
      expect(systemPrompt).not.toContain('free customer');
    });

    it('produces different system prompts for different request contexts', async () => {
      const dynamicInstructions = ({ requestContext: ctx }: { requestContext: RequestContext }) =>
        `You are serving a ${ctx.get('userTier')} customer.`;

      const enterprise = new RequestContext();
      enterprise.set('userTier', 'enterprise');
      const free = new RequestContext();
      free.set('userTier', 'free');

      const enterpriseRun = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Hello.',
        requestContext: enterprise,
        instructions: dynamicInstructions,
        fixtures: llm => llm.onMessage(/.*/, { content: 'Hi enterprise.' }),
      });

      // afterEach clears the journal between tests, but both runs are in one test,
      // so capture the first run's request before the second overwrites nothing
      // (requests accumulate within a single test).
      const enterprisePrompt = systemPromptOf(enterpriseRun.requests.at(-1)!);
      expect(enterprisePrompt).toContain('enterprise customer');

      const freeRun = await runLoopScenario({
        engine,
        llm: getMock(),
        prompt: 'Hello.',
        requestContext: free,
        instructions: dynamicInstructions,
        fixtures: llm => llm.onMessage(/.*/, { content: 'Hi free.' }),
      });

      const freePrompt = systemPromptOf(freeRun.requests.at(-1)!);
      expect(freePrompt).toContain('free customer');
      expect(freePrompt).not.toContain('enterprise customer');
    });

    // #33681: a per-call `instructions` replaces the default; `''` clears it rather than falling back.
    it.each([
      ['omitted', undefined, 'DEFAULT INSTRUCTIONS'],
      ['an explicit string', 'CALL INSTRUCTIONS', 'CALL INSTRUCTIONS'],
      ['empty', '', undefined],
    ] as const)(
      'uses the right instructions when the per-call override is %s',
      async (_label, instructions, expected) => {
        const llm = getMock();
        llm.onMessage(/.*/, { content: 'ok' });
        const { agent } = await createSharedAgent(llm, { engine, instructions: 'DEFAULT INSTRUCTIONS' });
        const callOptions = instructions === undefined ? {} : { instructions };

        for (const call of ['generate', 'stream'] as const) {
          const prompt = `Hello from ${call}.`;
          if (call === 'generate') {
            await agent.generate(prompt, callOptions);
          } else {
            // Durable engines wrap the stream in `{ output, cleanup }`.
            const result: any = await agent.stream(prompt, callOptions);
            for await (const _chunk of (result.output ?? result).fullStream) {
              // drain
            }
            result.cleanup?.();
          }

          // Find this call's own request so a call that sends none cannot pass on the other call's request.
          const request = llm.getRequests().find(r => JSON.stringify(r.body?.messages).includes(prompt));
          expect(request, call).toBeDefined();
          const systemPrompt = systemPromptOf(request!);
          expect(systemPrompt.includes('DEFAULT INSTRUCTIONS'), call).toBe(expected === 'DEFAULT INSTRUCTIONS');
          expect(systemPrompt.includes('CALL INSTRUCTIONS'), call).toBe(expected === 'CALL INSTRUCTIONS');
        }
      },
    );
  },
  { skip: ['fs'] },
); // dynamic-function instructions cannot be modeled by an instructions.md body
