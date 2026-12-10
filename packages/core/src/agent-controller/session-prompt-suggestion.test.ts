import { createOpenAI } from '@ai-sdk/openai-v5';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../agent';
import { useLoopScenarioAimock } from '../loop/test-utils/aimock/aimock-scenario';
import { MockMemory } from '../memory/mock';
import type { RequestContext } from '../request-context';
import { InMemoryStore } from '../storage/mock';
import { AgentController } from './agent-controller';
import type { AgentControllerRequestContext } from './types';

const PROMPT = 'Plan a weekend in Lisbon for me.';
const QUESTION = 'Here are two plans. Do you want the 2-day or the 3-day itinerary?';

describe('Session.suggestNextPrompt', () => {
  const getMock = useLoopScenarioAimock();
  const controllers: AgentController[] = [];
  afterEach(async () => {
    for (const controller of controllers.splice(0)) await controller.destroy();
  });

  function setup({ promptSuggestions = true }: { promptSuggestions?: boolean } = {}) {
    const llm = getMock();
    // The suggestion request quotes the user's prompt, so match it before the agent's turn.
    llm.on({ endpoint: 'chat', userMessage: /Write the user's next message\.$/ }, { content: 'The 3-day one' });
    llm.on({ endpoint: 'chat', userMessage: PROMPT }, { content: QUESTION });
    const openai = createOpenAI({ apiKey: 'aimock', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });

    const suggestionContexts: { resourceId: string; threadId: string | undefined }[] = [];
    const agent = new Agent({
      id: 'planner',
      name: 'planner',
      instructions: 'You plan trips.',
      model: openai('gpt-4o-mini'),
      ...(promptSuggestions
        ? {
            promptSuggestions: {
              // A model chosen per request, like an app that reads credentials from the session.
              model: ({ requestContext }: { requestContext: RequestContext }) => {
                const controller = requestContext.get('controller') as AgentControllerRequestContext;
                suggestionContexts.push({ resourceId: controller.resourceId, threadId: controller.threadId });
                return openai('gpt-4o-mini');
              },
            },
          }
        : {}),
    });
    const controller = new AgentController({
      id: 'suggestion-controller',
      storage: new InMemoryStore(),
      memory: new MockMemory(),
      modes: [{ id: 'default', name: 'Default', default: true, agent }],
    });
    controllers.push(controller);
    return { controller, llm, suggestionContexts };
  }

  async function startSession(controller: AgentController) {
    await controller.init();
    return controller.createSession({ id: 'traveller', ownerId: 'owner', resourceId: 'traveller-resource' });
  }

  it("suggests the reply to the agent's question with the session's request context", async () => {
    const { controller, llm, suggestionContexts } = setup();
    const session = await startSession(controller);
    await session.sendMessage({ content: PROMPT });

    const suggestion = await session.suggestNextPrompt();

    expect(suggestion?.text).toBe('The 3-day one');
    const threadId = session.thread.getId();
    expect(suggestionContexts).toEqual([{ resourceId: 'traveller-resource', threadId }]);
    const suggestionRequest = llm.getRequests().at(-1)!;
    expect(JSON.stringify(suggestionRequest.body)).toContain(`Assistant: ${QUESTION}`);
  });

  it('returns null without calling a model when the agent has suggestions off or no thread is open', async () => {
    const off = setup({ promptSuggestions: false });
    const session = await startSession(off.controller);
    expect(await session.suggestNextPrompt()).toBeNull();

    await session.sendMessage({ content: PROMPT });
    const requests = off.llm.getRequests().length;
    expect(await session.suggestNextPrompt()).toBeNull();
    expect(off.llm.getRequests()).toHaveLength(requests);
  });
});
