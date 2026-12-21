import { createAnthropic } from '@ai-sdk/anthropic-v6';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { MastraModelGateway } from '../../../../llm/model/gateways/base';
import type { GatewayLanguageModel } from '../../../../llm/model/gateways/base';
import { MastraGateway } from '../../../../llm/model/gateways/mastra';
import { ModelRouterLanguageModel } from '../../../../llm/model/router';
import { createTool, webSearchTool } from '../../../../tools';
import { describeForAllEngines, runLoopScenario, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * Web search on models served through the Mastra gateway.
 *
 * The gateway's chat endpoint only runs `openrouter:*` server tools. The built-in webSearchTool
 * resolved to the model provider's native tool (`openai.web_search`, ...), which the gateway
 * rejected with a 400 for OpenAI models and dropped without an error for Anthropic and Google
 * models, so the agent either failed every turn or lost web search.
 */

const OPENAI_MODEL = 'mastra/openai/gpt-6.1-sol';

const lanes = [
  { provider: 'OpenAI', model: OPENAI_MODEL },
  { provider: 'Anthropic', model: 'mastra/anthropic/claude-sonnet-5-5' },
  { provider: 'Google', model: 'mastra/google/gemini-3.8-flash' },
] as const;

const providerTool = (id: string, args: Record<string, unknown> = {}) => ({
  type: 'provider-defined',
  id,
  name: id.slice(id.indexOf('.') + 1),
  args,
});

/**
 * A host gateway shaped like Mastra Code's: every model id sits under its own prefix, `mastra/...`
 * ids are forwarded to the Mastra gateway, and any other id calls the provider directly.
 */
class HostGateway extends MastraModelGateway {
  readonly id = 'mastracode';
  readonly name = 'Host gateway';
  readonly #baseUrl: string;

  constructor(baseUrl: string) {
    super();
    this.#baseUrl = baseUrl;
  }

  async fetchProviders() {
    return {};
  }

  buildUrl() {
    return undefined;
  }

  async getApiKey() {
    return 'test-key';
  }

  async resolveLanguageModel({ providerId, modelId, apiKey }: { providerId: string; modelId: string; apiKey: string }) {
    if (providerId === 'mastra') {
      const [gatewayProviderId, ...rest] = modelId.split('/');
      return new MastraGateway({ apiKey, baseUrl: this.#baseUrl }).resolveLanguageModel({
        providerId: gatewayProviderId!,
        modelId: rest.join('/'),
        apiKey,
      });
    }
    return createAnthropic({ apiKey, baseURL: `${this.#baseUrl}/v1` })(modelId) as unknown as GatewayLanguageModel;
  }
}

describeForAllEngines('AIMock loop scenario: web search through the Mastra gateway', engine => {
  const getMock = useLoopScenarioAimock();

  // Recorded at the wire because the tool type on the request is the contract with the gateway.
  let sentBodies: any[] = [];
  const recordingFetch = async (input: any, init?: any) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(getMock().url) && typeof init?.body === 'string') sentBodies.push(JSON.parse(init.body));
    return realFetch(input, init);
  };
  let realFetch: typeof globalThis.fetch;
  beforeEach(() => {
    sentBodies = [];
    realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(recordingFetch);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const gatewayModel =
    (id: string, config: { customFetch?: typeof globalThis.fetch } = {}) =>
    () =>
      new ModelRouterLanguageModel(id as `${string}/${string}`, [
        new MastraGateway({ apiKey: 'test-key', baseUrl: getMock().url, ...config }),
      ]);

  const sentToolTypes = () => (sentBodies[0]?.tools ?? []).map((tool: { type: string }) => tool.type);

  async function runWithTools(model: () => any, tools: Record<string, unknown>) {
    const errors: string[] = [];
    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      prompt: 'What is the weather in London?',
      model,
      tools: tools as any,
      onError: ({ error }) => {
        errors.push(typeof error === 'string' ? error : error.message);
      },
      fixtures: llm => {
        llm.on({}, { content: 'Mostly clear, 4°C.' });
      },
    });
    return { text: await output.text, finishReason: await output.finishReason, errors: errors.join('\n') };
  }

  for (const lane of lanes) {
    it(`an agent with webSearchTool on a gateway ${lane.provider} model asks the gateway for its web search`, async () => {
      const { text } = await runWithTools(gatewayModel(lane.model), { web_search: webSearchTool });

      expect(text).toBe('Mostly clear, 4°C.');
      expect(sentToolTypes()).toEqual(['openrouter:web_search']);
    });
  }

  // Technical: the agent resolved webSearchTool to the model provider's native tool before the
  // request reached the gateway, and threw for every provider without one, although the gateway
  // runs its own web search for any tool-calling model.
  for (const model of [
    'mastra/deepseek/deepseek-v4-flash-latest',
    'mastra/~deepseek/deepseek-flash-latest',
    'mastra/~openai/gpt-sol-latest',
  ]) {
    it(`an agent with webSearchTool on ${model} asks the gateway for its web search`, async () => {
      const { text, errors } = await runWithTools(gatewayModel(model), { web_search: webSearchTool });

      expect(errors).toBe('');
      expect(text).toBe('Mostly clear, 4°C.');
      expect(sentBodies[0]?.model).toBe(model.slice('mastra/'.length));
      expect(sentToolTypes()).toEqual(['openrouter:web_search']);
    });
  }

  // Technical: a model built by MastraGateway.resolveLanguageModel and passed to the agent directly
  // reports `openrouter` as its provider, so webSearchTool could not tell it was on the gateway.
  for (const [providerId, modelId] of [
    ['deepseek', 'deepseek-v4-flash-latest'],
    ['openai', 'gpt-6.1-sol'],
  ] as const) {
    it(`an agent with webSearchTool on a ${providerId} model from MastraGateway.resolveLanguageModel asks the gateway for its web search`, async () => {
      const model = () =>
        new MastraGateway({ apiKey: 'test-key', baseUrl: getMock().url }).resolveLanguageModel({
          providerId,
          modelId,
          apiKey: 'test-key',
        });
      const { text, errors } = await runWithTools(model, { web_search: webSearchTool });

      expect(errors).toBe('');
      expect(text).toBe('Mostly clear, 4°C.');
      expect(sentBodies[0]?.model).toBe(`${providerId}/${modelId}`);
      expect(sentToolTypes()).toEqual(['openrouter:web_search']);
    });
  }

  it('web search is swapped without disturbing function tools or an explicit gateway search tool', async () => {
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up a value.',
      inputSchema: z.object({ key: z.string() }),
      execute: async () => ({ value: 'x' }),
    });

    await runWithTools(gatewayModel(OPENAI_MODEL), { lookup, web_search: webSearchTool });
    expect(sentToolTypes().sort()).toEqual(['function', 'openrouter:web_search']);

    sentBodies = [];
    await runWithTools(gatewayModel(OPENAI_MODEL), { search: providerTool('openrouter.web_search') });
    expect(sentToolTypes()).toEqual(['openrouter:web_search']);
  });

  it('a generate call through the gateway model sends the gateway web search', async () => {
    getMock().on({}, { content: 'Mostly clear, 4°C.' });

    await gatewayModel(OPENAI_MODEL)().doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'What is the weather in London?' }] }],
      tools: [providerTool('openai.web_search')],
    } as any);

    expect(sentToolTypes()).toEqual(['openrouter:web_search']);
  });

  const hostGatewayModel = (id: string) => () =>
    new ModelRouterLanguageModel(id as `${string}/${string}`, [new HostGateway(getMock().url)]);

  // Technical: the swap was keyed on the router's gateway id being `mastra`, so a host gateway
  // forwarding `mastra/...` models sent the native tool and the gateway answered 422.
  for (const nativeToolId of ['anthropic.web_search_20250305', 'openai.web_search']) {
    it(`a session that falls back to a gateway model behind a host gateway keeps web search (${nativeToolId})`, async () => {
      // The session's first model was a direct Anthropic/OpenAI one, so its native search tool is
      // still in the tool list when the fallback model runs.
      const { text, errors } = await runWithTools(
        hostGatewayModel('mastracode/mastra/deepseek/deepseek-v4-flash-latest'),
        { web_search: providerTool(nativeToolId) },
      );

      expect(errors).toBe('');
      expect(text).toBe('Mostly clear, 4°C.');
      expect(sentToolTypes()).toEqual(['openrouter:web_search']);
    });
  }

  it('an agent with webSearchTool on a gateway model behind a host gateway asks the gateway for its web search', async () => {
    const { text, errors } = await runWithTools(
      hostGatewayModel('mastracode/mastra/deepseek/deepseek-v4-flash-latest'),
      { web_search: webSearchTool },
    );

    expect(errors).toBe('');
    expect(text).toBe('Mostly clear, 4°C.');
    expect(sentToolTypes()).toEqual(['openrouter:web_search']);
  });

  it('a generate call to a gateway model behind a host gateway sends the gateway web search', async () => {
    getMock().on({}, { content: 'Mostly clear, 4°C.' });

    await hostGatewayModel('mastracode/mastra/alibaba/qwen4-max')().doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'What is the weather in London?' }] }],
      tools: [providerTool('anthropic.web_search_20250305')],
    } as any);

    expect(sentToolTypes()).toEqual(['openrouter:web_search']);
  });

  it('a model the host gateway sends straight to its provider keeps the native web search', async () => {
    const { text } = await runWithTools(hostGatewayModel('mastracode/anthropic/claude-sonnet-5-5'), {
      web_search: providerTool('anthropic.web_search_20250305'),
    });

    expect(text).toBe('Mostly clear, 4°C.');
    expect(sentToolTypes()).toEqual(['web_search_20250305']);
  });

  // Durable preparation logs a tool conversion error and runs the turn without any tools, so on
  // those engines the model answers as if web search were never configured.
  const itFailsOnDurablePreparation = engine === 'normal' || engine === 'fs' ? it : it.fails;

  itFailsOnDurablePreparation(
    'an agent with webSearchTool on a model that is not on the gateway and has no native web search fails with a message naming the supported providers',
    async () => {
      await expect(
        runWithTools(hostGatewayModel('mastracode/deepseek/deepseek-chat'), { web_search: webSearchTool }),
      ).rejects.toThrow(
        'The built-in webSearchTool supports OpenAI, Anthropic, Google, and xAI models. Could not infer a supported provider from "deepseek".',
      );
      expect(sentBodies).toHaveLength(0);
    },
  );

  it('the OAuth Anthropic route keeps the native Anthropic web search', async () => {
    // This route calls the Anthropic Messages API, which runs the native tool itself.
    const { text } = await runWithTools(gatewayModel(lanes[1].model, { customFetch: recordingFetch as any }), {
      web_search: webSearchTool,
    });

    expect(text).toBe('Mostly clear, 4°C.');
    expect(sentToolTypes()).toEqual(['web_search_20250305']);
  });

  it('a native provider tool the gateway cannot run fails with a message naming the tool', async () => {
    const { finishReason, errors } = await runWithTools(gatewayModel(OPENAI_MODEL), {
      code_interpreter: providerTool('openai.code_interpreter'),
    });

    expect(finishReason).toBe('error');
    expect(errors).toContain(`"openai.code_interpreter" cannot be used with "${OPENAI_MODEL}"`);
    expect(errors).toContain('Call the provider directly to use this tool.');
    // Nothing is sent, so the model cannot answer as if the tool were available.
    expect(sentBodies).toHaveLength(0);
  });

  it('a native web search tool with provider options fails instead of losing the options', async () => {
    const { finishReason, errors } = await runWithTools(gatewayModel(OPENAI_MODEL), {
      web_search: providerTool('openai.web_search', { searchContextSize: 'high' }),
    });

    expect(finishReason).toBe('error');
    expect(errors).toContain('does not accept "openai.web_search" options');
    expect(sentBodies).toHaveLength(0);
  });
});
