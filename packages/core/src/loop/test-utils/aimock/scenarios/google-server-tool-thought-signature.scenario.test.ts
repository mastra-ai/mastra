import type { IncomingMessage, ServerResponse } from 'node:http';
import { createGoogleGenerativeAI } from '@ai-sdk/google-v6';
import type { Mountable } from '@copilotkit/aimock';
import { LLMock } from '@copilotkit/aimock';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Agent } from '../../../../agent';
import { createTool } from '../../../../tools';

/**
 * Regression for #34082: when Gemini runs a server tool and calls a local tool
 * in the same step, the next request must replay the `toolCall` and
 * `toolResponse` parts with the signatures Gemini gave each of them. Gemini
 * rejects the request with HTTP 400 otherwise.
 *
 * AIMock's built-in Gemini fixtures have no server tool parts, so the Gemini
 * endpoint is served by a scripted handler mounted on the AIMock server.
 */

type GeminiPart = Record<string, unknown>;
type GeminiRequest = { contents: { role: string; parts: GeminiPart[] }[] };

class ScriptedGemini implements Mountable {
  responses: GeminiPart[][] = [];
  requests: GeminiRequest[] = [];

  async handleRequest(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (req.method !== 'POST' || !pathname.endsWith(':streamGenerateContent')) return false;
    let body = '';
    for await (const chunk of req) body += chunk;
    this.requests.push(JSON.parse(body));
    const parts = this.responses.shift();
    if (!parts) throw new Error(`No scripted Gemini response left for request ${this.requests.length}`);
    const chunk = {
      candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\n\n`);
    return true;
  }
}

const toolCall = { toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['mastra'] }, id: 'search_1' };
const toolResponse = { toolType: 'GOOGLE_SEARCH_WEB', response: { search_suggestions: 'ok' }, id: 'search_1' };
const functionCall = { name: 'lookupDocs', args: { q: 'mastra' } };

describe('AIMock scenario: Gemini server tool signatures beside a local tool call (#34082)', () => {
  const gemini = new ScriptedGemini();
  const llm = new LLMock({ port: 0 }).mount('/gemini', gemini);

  beforeAll(async () => {
    await llm.start();
  });

  afterEach(() => {
    gemini.responses = [];
    gemini.requests = [];
  });

  afterAll(async () => {
    await llm.stop();
  });

  /** Runs one server tool plus one local tool, and returns the server tool parts of the step-2 request. */
  async function replayedServerToolParts(callSignature: object, responseSignature: object) {
    const google = createGoogleGenerativeAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url}/gemini/v1beta` });
    const agent = new Agent({
      id: 'gemini-server-tool-agent',
      name: 'Gemini Server Tool Agent',
      instructions: 'Search the web and the docs.',
      model: google('gemini-3-pro-preview'),
      tools: {
        googleSearch: google.tools.googleSearch({}),
        lookupDocs: createTool({
          id: 'lookupDocs',
          description: 'Look up the docs',
          inputSchema: z.object({ q: z.string() }),
          execute: async () => ({ found: true }),
        }),
      },
    });
    gemini.responses = [
      [
        { toolCall, ...callSignature },
        { toolResponse, ...responseSignature },
        { functionCall, thoughtSignature: 'SIG_LOCAL' },
      ],
      [{ text: 'Done.' }],
    ];

    const stream = await agent.stream('What is Mastra?');
    await stream.consumeStream();

    expect(gemini.requests).toHaveLength(2);
    return gemini.requests[1]!.contents.flatMap(content => content.parts).filter(
      part => 'toolCall' in part || 'toolResponse' in part,
    );
  }

  it('replays each part with its own signature', async () => {
    const parts = await replayedServerToolParts({ thoughtSignature: 'SIG_CALL' }, { thoughtSignature: 'SIG_RESPONSE' });

    expect(parts).toEqual([
      { toolCall, thoughtSignature: 'SIG_CALL' },
      { toolResponse, thoughtSignature: 'SIG_RESPONSE' },
    ]);
  });

  it('does not copy the call signature onto an unsigned response', async () => {
    const parts = await replayedServerToolParts({ thoughtSignature: 'SIG_CALL' }, {});

    expect(parts).toEqual([{ toolCall, thoughtSignature: 'SIG_CALL' }, { toolResponse }]);
  });
});
