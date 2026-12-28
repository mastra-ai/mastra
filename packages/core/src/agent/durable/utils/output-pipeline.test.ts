import { describe, expect, it } from 'vitest';
import { RequestContext } from '../../../request-context';
import type { RunRegistryEntry } from '../types';
import { pipelineRequestContext } from './output-pipeline';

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
