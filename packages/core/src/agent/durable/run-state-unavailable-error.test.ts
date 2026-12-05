import { describe, expect, it } from 'vitest';
import { MastraError } from '../../error';
import { DurableRunStateUnavailableError } from './run-state-unavailable-error';
import { DurableProcessorRebuildError } from './utils/resolve-runtime';

describe('DurableRunStateUnavailableError', () => {
  it('names the field, its mode and source from the mode table, and the process', () => {
    const error = new DurableRunStateUnavailableError({ id: 'TEST_STATE_MISSING', field: 'memory', text: 'gone' });

    expect(error).toBeInstanceOf(MastraError);
    expect(error).toMatchObject({
      id: 'TEST_STATE_MISSING',
      message: 'gone',
      field: 'memory',
      mode: 'R',
      source: 'agent.getMemory',
      processId: process.pid,
      details: { field: 'memory', mode: 'R', source: 'agent.getMemory', processId: process.pid },
    });
  });

  it('keeps the processor rebuild message and the original cause object', () => {
    const cause = new Error('RESOLVER_DOWN');
    const error = new DurableProcessorRebuildError('agent-1', cause, 'inputProcessors');

    expect(error).toBeInstanceOf(DurableProcessorRebuildError);
    expect(error).toBeInstanceOf(DurableRunStateUnavailableError);
    expect(error.name).toBe('DurableProcessorRebuildError');
    expect(error.message).toBe(
      '[DurableAgent:agent-1] Failed to rebuild processor pipeline during cross-process rehydration: RESOLVER_DOWN',
    );
    expect(error.cause).toBe(cause);
    expect(error).toMatchObject({ field: 'inputProcessors', mode: 'R', details: { agentId: 'agent-1' } });

    const nonError = { reason: 'down' };
    expect(new DurableProcessorRebuildError('agent-1', nonError, 'memory').cause).toBe(nonError);
  });

  it('serializes the processor rebuild error with its code, fields and cause', () => {
    const json = JSON.parse(
      JSON.stringify(new DurableProcessorRebuildError('agent-1', new Error('RESOLVER_DOWN'), 'inputProcessors')),
    );

    expect(json).toMatchObject({
      code: 'DURABLE_AGENT_PROCESSOR_REBUILD_FAILED',
      details: { agentId: 'agent-1', field: 'inputProcessors', mode: 'R' },
      cause: { message: 'RESOLVER_DOWN' },
    });
    expect(new DurableProcessorRebuildError('agent-1', { reason: 'down' }).toJSON().cause).toBeDefined();
  });

  it('names no field, mode or source when the failure is not traced to one field', () => {
    const error = new DurableProcessorRebuildError('agent-1', new Error('RESOLVER_DOWN'));

    expect(error.field).toBeUndefined();
    expect(error.mode).toBeUndefined();
    expect(error.source).toBeUndefined();
    expect(error.details).toEqual({ agentId: 'agent-1', processId: process.pid });
  });
});
