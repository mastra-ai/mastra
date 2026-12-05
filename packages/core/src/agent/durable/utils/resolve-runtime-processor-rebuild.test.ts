import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { Mastra } from '../../../mastra';
import { Agent } from '../../agent';
import { globalRunRegistry } from '../run-registry';
import type { RunRegistryEntry } from '../types';
import { DurableProcessorRebuildError, rebuildRunToolsFromMastra } from './resolve-runtime';

type Field = Extract<keyof RunRegistryEntry, 'inputProcessors' | 'outputProcessors' | 'errorProcessors'>;

const runId = 'processor-rebuild-field';

afterEach(() => {
  globalRunRegistry.delete(runId);
});

async function rebuildWithFailing(failing: Field) {
  const cause = new Error('PROCESSOR_STORE_DOWN');
  // Resolvers work while Mastra registers the agent and fail once the run is rebuilt.
  let down = false;
  const resolver = (field: Field) => () => {
    if (down && field === failing) throw cause;
    return [];
  };
  const agent = new Agent({
    id: 'rebuild-agent',
    name: 'rebuild-agent',
    instructions: 'Answer.',
    model: new MockLanguageModelV2(),
    inputProcessors: resolver('inputProcessors'),
    outputProcessors: resolver('outputProcessors'),
    errorProcessors: resolver('errorProcessors'),
  });
  const mastra = new Mastra({ agents: { rebuildAgent: agent }, logger: false });
  down = true;

  const failure = await rebuildRunToolsFromMastra({
    mastra,
    runId,
    agentId: 'rebuild-agent',
    state: {} as any,
    rehydrateProcessors: true,
  }).then(
    () => undefined,
    error => error,
  );
  return { failure, cause };
}

/**
 * A process that did not start a run rebuilds its processors from the agent. When one resolver
 * throws, the error names that resolver's field rather than one picked by default.
 */
describe('rebuilding a run’s processors on another process', () => {
  it.each<Field>(['outputProcessors', 'errorProcessors'])('names %s when only its resolver fails', async failing => {
    const { failure, cause } = await rebuildWithFailing(failing);

    expect(failure).toBeInstanceOf(DurableProcessorRebuildError);
    expect(failure.cause).toBe(cause);
    expect(failure).toMatchObject({ field: failing, mode: 'R', details: { field: failing, mode: 'R' } });
  });

  // Building the tools lists the input processors first (to find skill processors), so the failure
  // surfaces from the tools rebuild, which can't tell which resolver threw. It names no field.
  it('names no field when the input processors fail while the tools are rebuilt', async () => {
    const { failure, cause } = await rebuildWithFailing('inputProcessors');

    expect(failure).toBeInstanceOf(DurableProcessorRebuildError);
    expect(failure.cause).toBe(cause);
    expect(failure.field).toBeUndefined();
    expect(failure.mode).toBeUndefined();
    expect(failure.details).not.toHaveProperty('field');
  });
});
