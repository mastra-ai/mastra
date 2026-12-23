/**
 * A cold resume (another Mastra instance on the same storage) whose tools
 * resolver throws must reject instead of continuing the run with no tools (#33469).
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { MastraError } from '../../../error';
import { Mastra } from '../../../mastra';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage/mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function createModel(seenTools: string[][]) {
  let calls = 0;
  return new MockLanguageModelV2({
    doStream: async (opts: any) => {
      const call = ++calls;
      seenTools.push((opts.tools ?? []).map((t: { name: string }) => t.name));
      return {
        stream: convertArrayToReadableStream(
          call === 1
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'tool-call', toolCallId: 'c1', toolName: 'guarded', input: '{"v":"x"}' },
                { type: 'finish', finishReason: 'tool-calls', usage },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: 'done' },
                { type: 'text-end', id: 't' },
                { type: 'finish', finishReason: 'stop', usage },
              ],
        ),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  }) as unknown as LanguageModelV2;
}

describe('DurableAgent cold resume when the tools resolver fails (#33469)', () => {
  it('rejects approveToolCall() and keeps the run resumable', async () => {
    const seenTools: string[][] = [];
    const model = createModel(seenTools);
    let executed = 0;
    const guarded = createTool({
      id: 'guarded',
      description: 'x',
      inputSchema: z.object({ v: z.string() }),
      requireApproval: true,
      execute: async () => {
        executed++;
        return { ok: 1 };
      },
    });
    const makeAgent = (tools: any) =>
      createDurableAgent({ agent: new Agent({ id: 'a', name: 'a', instructions: 'x', model, tools }) });

    const storage = new InMemoryStore();
    const agent1 = makeAgent(() => ({ guarded }));
    new Mastra({ storage, agents: { a: agent1 }, logger: false });
    const r1 = await agent1.stream('hi', { requestContext: new RequestContext() });
    for await (const ch of r1.output.fullStream) if (ch.type === 'tool-call-approval') break;
    await new Promise(r => setTimeout(r, 300));
    expect(seenTools).toEqual([['guarded']]);

    const agent2 = makeAgent(() => {
      throw new Error('tools backend unavailable');
    });
    new Mastra({ storage, agents: { a: agent2 }, logger: false });

    const err = await agent2.approveToolCall({ runId: r1.runId, requestContext: new RequestContext() }).then(
      () => undefined,
      e => e,
    );
    expect(err).toBeInstanceOf(MastraError);
    expect(err.id).toBe('DURABLE_RESUME_TOOLS_REBUILD_FAILED');
    expect(err.message).toMatch(/tools backend unavailable/);
    expect((err.cause as Error).message).toBe('tools backend unavailable');
    expect(executed).toBe(0);
    expect(seenTools).toHaveLength(1);

    // Once the resolver works again the parked run resumes normally.
    const agent3 = makeAgent(() => ({ guarded }));
    new Mastra({ storage, agents: { a: agent3 }, logger: false });
    const res = await agent3.approveToolCall({ runId: r1.runId, requestContext: new RequestContext() });
    const types: string[] = [];
    for await (const ch of res.fullStream) types.push(ch.type);
    expect(types).toContain('tool-result');
    expect(executed).toBe(1);
    expect(seenTools[1]).toEqual(['guarded']);
  }, 20000);
});
