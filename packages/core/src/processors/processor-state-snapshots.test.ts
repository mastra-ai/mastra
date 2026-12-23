import { describe, expect, it, vi } from 'vitest';
import { ConsoleLogger } from '../logger';
import type { ChunkType } from '../stream';
import { ProcessorRunner } from './runner';
import type { ProcessorState } from './runner';

const SNAPSHOT = 'x'.repeat(10_000);

function stepFinish(step: number) {
  return {
    type: 'step-finish',
    runId: 'sub-run',
    from: 'AGENT',
    payload: {
      stepResult: { reason: 'tool-calls' },
      metadata: { request: { body: SNAPSHOT } },
      output: {
        usage: { totalTokens: step },
        steps: Array.from({ length: step }, () => ({ request: { body: SNAPSHOT }, response: SNAPSHOT })),
      },
      messages: { all: [SNAPSHOT] },
    },
  };
}

function delegated(output: unknown, from = 'AGENT') {
  return {
    type: 'tool-output',
    runId: 'run',
    from: 'USER',
    payload: { toolCallId: 'call', toolName: 'agent-task', output: { ...(output as object), from } },
  };
}

async function run(chunks: unknown[]) {
  const seen: unknown[] = [];
  const processOutputStream = vi.fn(async ({ part }: { part: ChunkType }) => {
    seen.push(part);
    return part;
  });
  const runner = new ProcessorRunner({
    inputProcessors: [],
    outputProcessors: [{ id: 'reader', processOutputStream }],
    logger: new ConsoleLogger({ level: 'error' }),
    agentName: 'test',
  });
  const states = new Map<string, ProcessorState>();
  const emitted: unknown[] = [];
  for (const chunk of chunks) emitted.push((await runner.processPart(chunk as ChunkType, states)).part);
  return { seen, emitted, kept: states.get('reader')!.streamParts as any[] };
}

describe('model snapshots in the stream parts a processor state keeps (#32395)', () => {
  it.each([
    ['a sub-agent', (step: number) => delegated(stepFinish(step))],
    ['the agent itself', (step: number) => stepFinish(step)],
  ])('are dropped from chunks of %s, while the live chunk stays whole', async (_name, chunk) => {
    const chunks = Array.from({ length: 9 }, (_, i) => chunk(i + 1));
    const before = structuredClone(chunks);
    const { seen, emitted, kept } = await run(chunks);

    expect(kept).toHaveLength(9);
    expect(JSON.stringify(kept)).not.toContain(SNAPSHOT);
    expect(JSON.stringify(kept[8])).toContain('"totalTokens":9');
    expect(chunks).toEqual(before);
    chunks.forEach((original, i) => {
      expect(seen[i]).toBe(original);
      expect(emitted[i]).toBe(original);
    });
  });

  it('keeps data a tool wrote itself', async () => {
    const chunk = delegated(stepFinish(1), 'USER');
    const before = structuredClone(chunk);
    const { kept } = await run([chunk]);
    expect(kept[0]).toBe(chunk);
    expect(chunk).toEqual(before);
  });
});
