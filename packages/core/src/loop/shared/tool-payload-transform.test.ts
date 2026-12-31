import { describe, expect, it } from 'vitest';
import type { CoreTool } from '../../tools/types';
import { applyToolPayloadTransformToChunk } from './tool-payload-transform';

describe('applyToolPayloadTransformToChunk', () => {
  it('stamps the tool title on streaming-start chunks and leaves untitled tools untouched', async () => {
    const tools = {
      search: { title: 'Search the web' },
      plain: {},
    } as unknown as Record<string, CoreTool>;
    const titled = {
      type: 'tool-call-input-streaming-start',
      runId: 'run-1',
      from: 'AGENT',
      payload: { toolCallId: 'tc-1', toolName: 'search' },
    };
    const untitled = { ...titled, payload: { toolCallId: 'tc-2', toolName: 'plain' } };

    const stamped = await applyToolPayloadTransformToChunk(titled, { tools });
    expect(stamped.payload).toEqual({ toolCallId: 'tc-1', toolName: 'search', title: 'Search the web' });

    const untouched = await applyToolPayloadTransformToChunk(untitled, { tools });
    expect(untouched).toBe(untitled);
  });

  it('attaches the input-delta transform to tool-call-delta chunks (#33473)', async () => {
    const chunk = {
      type: 'tool-call-delta',
      runId: 'run-1',
      from: 'AGENT',
      payload: { toolCallId: 'tc-1', toolName: 'lookup', argsTextDelta: 'hunter2' },
    };
    const phases: string[] = [];
    const out: any = await applyToolPayloadTransformToChunk(chunk, {
      policy: {
        targets: ['display'],
        transformToolPayload: ({ phase }: { phase: string }) => {
          phases.push(phase);
          return phase === 'input-delta' ? { redacted: true } : undefined;
        },
      } as any,
    });
    expect(phases).toEqual(['input-delta']);
    expect(out).not.toBe(chunk);
    expect(JSON.stringify(out.metadata)).toContain('redacted');
  });
});
