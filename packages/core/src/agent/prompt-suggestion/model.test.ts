import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MastraModelConfig } from '../../llm/model/shared.types';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { Agent } from '../agent';

type ProviderRequest = { url: string; model?: string; headers: Headers };

const QUESTION = 'Do you want the 2-day or the 3-day itinerary?';

/** Answers every request in both Anthropic's and OpenAI's format, and records it. */
function stubProviders() {
  const requests: ProviderRequest[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    requests.push({ url: String(input), model: body.model, headers: new Headers(init?.headers) });
    return Response.json({
      id: 'm',
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [{ type: 'text', text: QUESTION }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      choices: [{ index: 0, message: { role: 'assistant', content: QUESTION }, finish_reason: 'stop' }],
      usage: { input_tokens: 1, output_tokens: 1, prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });
  return requests;
}

/** Runs an agent registered on `Mastra`, as an app does, and returns the requests it made: its own, then the suggestion's. */
async function requestsOf(model: MastraModelConfig, runModel?: MastraModelConfig) {
  const requests = stubProviders();
  const agent = new Agent({
    id: 'planner',
    name: 'Planner',
    instructions: 'You plan trips.',
    model,
    memory: new MockMemory(),
    defaultOptions: { suggestNextPrompt: true },
  });
  const mastra = new Mastra({ agents: { planner: agent }, logger: false });

  await mastra.getAgent('planner').generate('Plan a weekend in Lisbon.', {
    memory: { thread: 'trip', resource: 'traveller' },
    ...(runModel ? { model: runModel } : {}),
  });
  await vi.waitFor(() => expect(requests).toHaveLength(2), { timeout: 5_000 });
  return { run: requests[0]!, suggestion: requests[1]! };
}

describe("the model 'auto' suggests with", () => {
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-key');
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("is the low-cost one of the agent's provider", async () => {
    const { run, suggestion } = await requestsOf('anthropic/claude-opus-5-5');

    expect(run.model).toBe('claude-opus-5-5');
    expect(suggestion.model).toBe('claude-haiku-5-5');
    expect(suggestion.url).toBe(run.url);
  });

  it("is called with the agent's own key and headers", async () => {
    const { suggestion } = await requestsOf({
      id: 'anthropic/claude-opus-5-5',
      apiKey: 'tenant-key',
      headers: { 'x-tenant': 'acme' },
    });

    expect(suggestion.model).toBe('claude-haiku-5-5');
    expect(suggestion.headers.get('x-api-key')).toBe('tenant-key');
    expect(suggestion.headers.get('x-tenant')).toBe('acme');
  });

  it("follows the run's own model", async () => {
    const { suggestion } = await requestsOf('openai/gpt-6', 'anthropic/claude-opus-5-5');

    expect(suggestion.model).toBe('claude-haiku-5-5');
  });

  it("is the agent's own on a custom endpoint, which may not serve another", async () => {
    const { run, suggestion } = await requestsOf({
      id: 'anthropic/claude-opus-5-5',
      url: 'https://proxy.example.com/v1',
      apiKey: 'proxy-key',
    });

    expect(suggestion.model).toBe('claude-opus-5-5');
    expect(suggestion.url).toBe(run.url);
    expect(suggestion.headers.get('authorization')).toBe('Bearer proxy-key');
  });
});
