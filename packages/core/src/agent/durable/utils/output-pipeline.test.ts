import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { Mastra } from '../../../mastra';
import type { OutputProcessor } from '../../../processors';
import { MASTRA_SCOPES_KEY, RequestContext } from '../../../request-context';
import { Agent } from '../../agent';
import { getRunAgentScopes } from '../../scopes';
import { deleteRunRegistryEntry } from '../run-registry';
import type { RunRegistryEntry } from '../types';
import { installOutputProcessors, pipelineRequestContext } from './output-pipeline';

/** A request context that names its caller. */
function callerContext(caller: string) {
  const context = new RequestContext();
  context.set('caller', caller);
  return context;
}

describe('pipelineRequestContext', () => {
  // A worker that rebuilt its entry for an earlier segment keeps that caller's context there; a step of a
  // segment another caller resumed elsewhere must give the processors its own caller's context.
  it("prefers the step's context to a context an entry rebuilt for an earlier caller", () => {
    const entry = { requestContext: callerContext('first'), requestContextRebuilt: true } as RunRegistryEntry;
    const step = callerContext('second');

    expect(pipelineRequestContext(entry, 'run-1', step)?.get('caller')).toBe('second');
  });

  it("falls back to the entry's context for a step without one", () => {
    const entry = { requestContext: callerContext('first'), requestContextRebuilt: true } as RunRegistryEntry;

    expect(pipelineRequestContext(entry, 'run-1', undefined)?.get('caller')).toBe('first');
  });
});

describe('installOutputProcessors', () => {
  // Finalization installs only the output processors when the full rebuild failed, so a run whose output
  // processors aren't from defaultOptions must not depend on resolving them.
  it("doesn't resolve defaultOptions when only the run's other processor lists came from them", async () => {
    const redact: OutputProcessor = { id: 'redact', processOutputResult: ({ messages }) => messages };
    const agent = new Agent({
      id: 'output-only-agent',
      name: 'output-only-agent',
      instructions: 'Answer.',
      model: new MockLanguageModelV2(),
      outputProcessors: [redact],
      defaultOptions: () => {
        throw new Error('defaults unavailable here');
      },
    });
    const mastra = new Mastra({ agents: { agent }, logger: false });

    try {
      const entry = await installOutputProcessors({
        mastra,
        runId: 'run-1',
        input: {
          agentId: 'output-only-agent',
          requestContextEntries: {},
          options: { optionSources: { inputProcessors: 'defaults', errorProcessors: 'defaults' } },
        },
        scopeGrant: undefined,
      });

      expect(entry?.outputProcessors?.map(processor => processor.id)).toEqual(['output-only-agent-output-processor']);
    } finally {
      deleteRunRegistryEntry('run-1', mastra);
    }
  });

  // A worker new to the run resolves its defaultOptions with the scopes the run holds, so output
  // processors that depend on them run there as they do in the run's model steps.
  it("resolves defaultOptions' output processors with the scopes the run holds", async () => {
    const redact: OutputProcessor = { id: 'redact', processOutputResult: ({ messages }) => messages };
    const agent = new Agent({
      id: 'scoped-output-agent',
      name: 'scoped-output-agent',
      instructions: 'Answer.',
      model: new MockLanguageModelV2(),
      defaultOptions: ({ requestContext }) => ({
        outputProcessors: getRunAgentScopes(requestContext).includes('org:a') ? [redact] : [],
      }),
    });
    const mastra = new Mastra({ agents: { agent }, logger: false });

    try {
      const entry = await installOutputProcessors({
        mastra,
        runId: 'run-1',
        input: {
          agentId: 'scoped-output-agent',
          requestContextEntries: { [MASTRA_SCOPES_KEY]: ['org:a'] },
          options: { optionSources: { outputProcessors: 'defaults' } },
        },
        scopeGrant: { version: 1, scopes: ['org:a'] },
      });

      const steps = (entry?.outputProcessors ?? []).flatMap(processor =>
        Object.keys((processor as { steps?: object }).steps ?? {}),
      );
      expect(steps).toEqual(['processor:redact']);
    } finally {
      deleteRunRegistryEntry('run-1', mastra);
    }
  });
});
