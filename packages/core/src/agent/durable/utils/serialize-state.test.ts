/**
 * Tests for packages/core/src/agent/durable/utils/serialize-state.ts
 *
 * All helpers under test are pure functions — no I/O, no async behaviour,
 * no mocking required. The suite covers every exported utility that can be
 * exercised without a live LLM or message-list object.
 */
import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { claimSpanError } from '../../../observability/error-count';
import { MessageList } from '../../message-list';
import type { TripwireData } from '../../trip-wire';

import {
  createWorkflowInput,
  deserializeDate,
  serializeDate,
  serializeDurableOptions,
  serializeDurableState,
  serializeError,
  serializeModelConfig,
  serializeModelList,
  serializeModelSettings,
  serializeScorersConfig,
  serializeToolMetadata,
  serializeToolsMetadata,
} from './serialize-state';

describe('createWorkflowInput input tripwires (COR-1481)', () => {
  it('preserves the origin of a wrapped tool failure through durable serialization', () => {
    const error = Object.freeze(new Error('tool failed'));
    expect(claimSpanError(error, 'trace', 'tool')).toBeTypeOf('string');
    const transported = JSON.parse(JSON.stringify(serializeError(new Error('wrapper', { cause: error }))));
    expect(claimSpanError(transported, 'trace', 'agent')).toBeUndefined();
  });
  function serializeTripwire(inputTripwire: TripwireData) {
    return createWorkflowInput({
      runId: 'blocked-run',
      agentId: 'preflight-agent',
      messageId: 'blocked-message',
      messageList: new MessageList(),
      tools: {},
      model: new MockLanguageModelV2(),
      options: {},
      state: {},
      inputTripwire,
    });
  }

  const rejection = { reason: 'Invalid deploy target', retry: false, processorId: 'preflight' };

  it('detaches JSON metadata from the live registry payload before crossing processes', () => {
    const metadata = { target: { environment: 'staging' }, failures: ['not-authorized'] };
    const liveTripwire = { ...rejection, metadata };
    const input = serializeTripwire(liveTripwire);
    const persisted = JSON.parse(JSON.stringify(input));
    metadata.target.environment = 'production';
    metadata.failures.push('later-mutation');

    expect(input.inputTripwire).toEqual({
      ...rejection,
      metadata: { target: { environment: 'staging' }, failures: ['not-authorized'] },
    });
    expect(persisted.inputTripwire).toEqual(input.inputTripwire);
    expect(liveTripwire.metadata).toBe(metadata);
    expect(liveTripwire.metadata.target.environment).toBe('production');
  });

  it.each(['cyclic', 'bigint'] as const)('keeps the rejection when %s metadata cannot cross processes', kind => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const metadata = kind === 'cyclic' ? cyclic : { value: 1n };
    const liveTripwire = { ...rejection, metadata };
    const input = serializeTripwire(liveTripwire);

    expect(JSON.parse(JSON.stringify(input)).inputTripwire).toEqual(rejection);
    expect(input.inputTripwire).not.toHaveProperty('metadata');
    expect(liveTripwire.metadata).toBe(metadata);
  });

  it('snapshots metadata once even when toJSON returns different values on subsequent reads', () => {
    let reads = 0;
    const metadata = { toJSON: () => ({ read: ++reads }) };
    const liveTripwire = { ...rejection, metadata };
    const input = serializeTripwire(liveTripwire);

    expect(JSON.parse(JSON.stringify(input)).inputTripwire).toEqual({ ...rejection, metadata: { read: 1 } });
    expect(JSON.parse(JSON.stringify(input)).inputTripwire?.metadata).toEqual({ read: 1 });
    expect(reads).toBe(1);
    expect(liveTripwire.metadata).toBe(metadata);
  });
});

// ---------------------------------------------------------------------------
// serializeError
// ---------------------------------------------------------------------------

describe('serializeError', () => {
  it('serialises a plain Error instance', () => {
    const err = new Error('something broke');
    const result = serializeError(err);
    expect(result.name).toBe('Error');
    expect(result.message).toBe('something broke');
    expect(result.stack).toBeDefined();
  });

  it('serialises a subclassed Error preserving name', () => {
    class CustomError extends Error {
      constructor(msg: string) {
        super(msg);
        this.name = 'CustomError';
      }
    }
    const result = serializeError(new CustomError('custom'));
    expect(result.name).toBe('CustomError');
    expect(result.message).toBe('custom');
  });

  it('serialises a string as an Error with name "Error"', () => {
    const result = serializeError('raw string error');
    expect(result.name).toBe('Error');
    expect(result.message).toBe('raw string error');
    expect(result.stack).toBeUndefined();
  });

  it('serialises a number', () => {
    const result = serializeError(42);
    expect(result.name).toBe('Error');
    expect(result.message).toBe('42');
  });

  it('serialises null', () => {
    const result = serializeError(null);
    expect(result.name).toBe('Error');
    expect(result.message).toBe('null');
  });

  it('serialises undefined', () => {
    const result = serializeError(undefined);
    expect(result.name).toBe('Error');
    expect(result.message).toBe('undefined');
  });

  it('serialises a plain object via String()', () => {
    const result = serializeError({ code: 500 });
    expect(result.name).toBe('Error');
    expect(result.message).toBe('[object Object]');
  });
});

// ---------------------------------------------------------------------------
// serializeDate / deserializeDate
// ---------------------------------------------------------------------------

describe('serializeDate', () => {
  it('converts a Date to an ISO 8601 string', () => {
    const d = new Date('2024-03-15T12:00:00.000Z');
    expect(serializeDate(d)).toBe('2024-03-15T12:00:00.000Z');
  });

  it('returns undefined for undefined input', () => {
    expect(serializeDate(undefined)).toBeUndefined();
  });

  it('round-trips through deserializeDate', () => {
    const original = new Date('2025-01-01T00:00:00.000Z');
    const iso = serializeDate(original);
    const restored = deserializeDate(iso);
    expect(restored?.getTime()).toBe(original.getTime());
  });
});

describe('deserializeDate', () => {
  it('converts an ISO string back to a Date', () => {
    const result = deserializeDate('2024-06-01T10:30:00.000Z');
    expect(result).toBeInstanceOf(Date);
    expect(result?.toISOString()).toBe('2024-06-01T10:30:00.000Z');
  });

  it('returns undefined for undefined input', () => {
    expect(deserializeDate(undefined)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// serializeModelConfig
// ---------------------------------------------------------------------------

describe('serializeModelConfig', () => {
  const fakeModel = {
    provider: 'openai',
    modelId: 'gpt-4o',
    specificationVersion: 'v1' as any,
  } as any;

  it('extracts provider, modelId, and specificationVersion', () => {
    const result = serializeModelConfig(fakeModel);
    expect(result.provider).toBe('openai');
    expect(result.modelId).toBe('gpt-4o');
    expect(result.specificationVersion).toBe('v1');
  });

  it('builds originalConfig as "provider/modelId"', () => {
    const result = serializeModelConfig(fakeModel);
    expect(result.originalConfig).toBe('openai/gpt-4o');
  });

  it('does not include model settings (those come from execution options)', () => {
    const result = serializeModelConfig(fakeModel);
    expect(result).not.toHaveProperty('settings');
    expect(result).not.toHaveProperty('temperature');
  });
});

// ---------------------------------------------------------------------------
// serializeModelList
// ---------------------------------------------------------------------------

describe('serializeModelList', () => {
  const makeEntry = (id: string, enabled?: boolean) => ({
    id,
    model: { provider: 'openai', modelId: 'gpt-4o', specificationVersion: 'v1' as any } as any,
    maxRetries: 3,
    enabled,
  });

  it('serialises all entries when none are disabled', () => {
    const result = serializeModelList([makeEntry('a'), makeEntry('b')]);
    expect(result).toHaveLength(2);
    expect(result[0].id).toBe('a');
    expect(result[1].id).toBe('b');
  });

  it('filters out entries where enabled = false', () => {
    const result = serializeModelList([makeEntry('a', true), makeEntry('b', false)]);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('a');
  });

  it('keeps entries where enabled is undefined (default on)', () => {
    const result = serializeModelList([makeEntry('a', undefined)]);
    expect(result).toHaveLength(1);
  });

  it('returns empty array for empty input', () => {
    expect(serializeModelList([])).toEqual([]);
  });

  it('includes maxRetries in each entry', () => {
    const result = serializeModelList([makeEntry('x')]);
    expect(result[0].maxRetries).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// serializeScorersConfig
// ---------------------------------------------------------------------------

describe('serializeScorersConfig', () => {
  it('extracts scorerName from a scorer object with name property', () => {
    const result = serializeScorersConfig({
      accuracy: { scorer: { name: 'AccuracyScorer' } },
    });
    expect(result.accuracy.scorerName).toBe('AccuracyScorer');
  });

  it('uses the scorer string directly when scorer is a string', () => {
    const result = serializeScorersConfig({
      quality: { scorer: 'QualityScorer' },
    });
    expect(result.quality.scorerName).toBe('QualityScorer');
  });

  it('includes sampling config when provided', () => {
    const result = serializeScorersConfig({
      perf: { scorer: 'PerfScorer', sampling: { type: 'ratio', rate: 0.5 } },
    });
    expect(result.perf.sampling).toEqual({ type: 'ratio', rate: 0.5 });
  });

  it('omits sampling when not provided', () => {
    const result = serializeScorersConfig({
      basic: { scorer: 'BasicScorer' },
    });
    expect(result.basic).not.toHaveProperty('sampling');
  });

  it('handles multiple scorers', () => {
    const result = serializeScorersConfig({
      a: { scorer: 'A' },
      b: { scorer: 'B', sampling: { type: 'none' } },
    });
    expect(Object.keys(result)).toHaveLength(2);
    expect(result.a.scorerName).toBe('A');
    expect(result.b.sampling).toEqual({ type: 'none' });
  });

  it('returns empty object for empty input', () => {
    expect(serializeScorersConfig({})).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// serializeDurableState
// ---------------------------------------------------------------------------

describe('serializeDurableState', () => {
  it('serialises all provided fields', () => {
    const result = serializeDurableState({
      threadId: 'thread-1',
      resourceId: 'resource-1',
      threadExists: true,
      savePerStep: false,
      observationalMemory: true,
    });
    expect(result.threadId).toBe('thread-1');
    expect(result.resourceId).toBe('resource-1');
    expect(result.threadExists).toBe(true);
    expect(result.savePerStep).toBe(false);
    expect(result.observationalMemory).toBe(true);
  });

  it('returns undefined for omitted optional fields', () => {
    const result = serializeDurableState({});
    expect(result.threadId).toBeUndefined();
    expect(result.resourceId).toBeUndefined();
  });

  it('preserves memoryConfig when provided', () => {
    const memCfg = { lastMessages: 10 } as any;
    const result = serializeDurableState({ memoryConfig: memCfg });
    expect(result.memoryConfig).toEqual({ lastMessages: 10 });
  });
});

// ---------------------------------------------------------------------------
// serializeDurableOptions
// ---------------------------------------------------------------------------

describe('serializeDurableOptions', () => {
  it('serialises basic scalar options', () => {
    const result = serializeDurableOptions({
      maxSteps: 10,
      modelSettings: { temperature: 0.7 },
      requireToolApproval: true,
    });
    expect(result.maxSteps).toBe(10);
    expect(result.modelSettings?.temperature).toBe(0.7);
    expect(result.requireToolApproval).toBe(true);
  });

  it('serialises string toolChoice directly', () => {
    const result = serializeDurableOptions({ toolChoice: 'auto' });
    expect(result.toolChoice).toBe('auto');
  });

  it('serialises "none" and "required" toolChoice strings', () => {
    expect(serializeDurableOptions({ toolChoice: 'none' }).toolChoice).toBe('none');
    expect(serializeDurableOptions({ toolChoice: 'required' }).toolChoice).toBe('required');
  });

  it('serialises { type: "tool", toolName } object toolChoice', () => {
    const result = serializeDurableOptions({
      toolChoice: { type: 'tool', toolName: 'search' },
    });
    expect(result.toolChoice).toEqual({ type: 'tool', toolName: 'search' });
  });

  it('drops unknown toolChoice object shapes', () => {
    const result = serializeDurableOptions({
      toolChoice: { type: 'unknown-type' } as any,
    });
    expect(result.toolChoice).toBeUndefined();
  });

  it('preserves activeTools array', () => {
    const result = serializeDurableOptions({ activeTools: ['search', 'calculator'] });
    expect(result.activeTools).toEqual(['search', 'calculator']);
  });

  it('returns all undefined when options is empty', () => {
    const result = serializeDurableOptions({});
    expect(result.maxSteps).toBeUndefined();
    expect(result.modelSettings?.temperature).toBeUndefined();
    expect(result.toolChoice).toBeUndefined();
  });

  it('strips ALL headers from serialized modelSettings — they live on RunRegistryEntry instead', () => {
    // No headers should ever reach durable storage. Any header could carry
    // credentials; the safest approach is to keep them all off the wire.
    // Headers are stored on the in-process RunRegistryEntry and merged back
    // at LLM call time.
    const result = serializeDurableOptions({
      modelSettings: {
        temperature: 0.5,
        headers: {
          'X-Trace-Id': 'trace-1',
          Authorization: 'Bearer sk-secret',
          'X-Api-Key': 'sk-leaked',
          'x-custom-header': 'custom-value',
        },
      } as any,
    });

    expect(result.modelSettings?.temperature).toBe(0.5);
    // No headers property at all on the serialized output.
    expect(result.modelSettings?.headers).toBeUndefined();

    // Nothing on the serialized output should contain any header values.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('trace-1');
    expect(serialized).not.toContain('sk-secret');
    expect(serialized).not.toContain('sk-leaked');
    expect(serialized).not.toContain('custom-value');
  });
});

// ---------------------------------------------------------------------------
// serializeModelSettings — timeout budgets (#21724)
// ---------------------------------------------------------------------------

describe('serializeModelSettings timeout', () => {
  it('retains timeout budgets so cold recovery re-arms the run-level deadline', () => {
    const result = serializeModelSettings({
      temperature: 0.5,
      timeout: { totalMs: 30_000, stepMs: 5_000, firstChunkMs: 1_000 },
    });
    expect(result?.timeout).toEqual({ totalMs: 30_000, stepMs: 5_000, firstChunkMs: 1_000 });
    expect(result?.temperature).toBe(0.5);
  });

  it('retains a totalMs-only timeout', () => {
    const result = serializeModelSettings({ timeout: { totalMs: 30_000 } });
    expect(result?.timeout).toEqual({ totalMs: 30_000 });
  });

  it('drops non-finite and non-positive timeout values', () => {
    const result = serializeModelSettings({
      temperature: 0.5,
      timeout: { totalMs: Number.POSITIVE_INFINITY, stepMs: -1, firstChunkMs: 0 },
    });
    expect(result?.timeout).toBeUndefined();
    expect(result?.temperature).toBe(0.5);
  });

  it('drops non-numeric timeout values while keeping valid siblings', () => {
    const result = serializeModelSettings({
      timeout: { totalMs: '30000', stepMs: 5_000 } as any,
    });
    expect(result?.timeout).toEqual({ stepMs: 5_000 });
  });

  it('drops a non-object timeout', () => {
    const result = serializeModelSettings({ temperature: 0.5, timeout: 30_000 as any });
    expect(result?.timeout).toBeUndefined();
  });

  it('omits the timeout key entirely when absent', () => {
    const result = serializeModelSettings({ temperature: 0.5 });
    expect(result).not.toHaveProperty('timeout');
  });
});

// ---------------------------------------------------------------------------
// serializeToolMetadata
// ---------------------------------------------------------------------------

describe('serializeToolMetadata', () => {
  const baseTool = {
    description: 'A test tool',
    execute: async () => 'result',
  } as any;

  it('uses the name argument as the serialised name', () => {
    const result = serializeToolMetadata('myTool', baseTool);
    expect(result.name).toBe('myTool');
  });

  it('uses tool.id as id when available', () => {
    const tool = { ...baseTool, id: 'tool-123' };
    const result = serializeToolMetadata('myTool', tool);
    expect(result.id).toBe('tool-123');
  });

  it('falls back to name as id when tool.id is absent', () => {
    const result = serializeToolMetadata('myTool', baseTool);
    expect(result.id).toBe('myTool');
  });

  it('includes description', () => {
    const result = serializeToolMetadata('myTool', baseTool);
    expect(result.description).toBe('A test tool');
  });

  it('defaults inputSchema to { type: "object" } when no parameters', () => {
    const result = serializeToolMetadata('myTool', baseTool);
    expect(result.inputSchema).toEqual({ type: 'object' });
  });

  it('uses parameters directly when they already look like JSON Schema', () => {
    const tool = { ...baseTool, parameters: { type: 'object', properties: { q: { type: 'string' } } } };
    const result = serializeToolMetadata('myTool', tool as any);
    expect(result.inputSchema).toEqual({ type: 'object', properties: { q: { type: 'string' } } });
  });

  it('uses jsonSchema property when present (zod-converted schema)', () => {
    const tool = { ...baseTool, parameters: { jsonSchema: { type: 'object', properties: {} } } };
    const result = serializeToolMetadata('myTool', tool as any);
    expect(result.inputSchema).toEqual({ type: 'object', properties: {} });
  });
});

// ---------------------------------------------------------------------------
// serializeToolsMetadata
// ---------------------------------------------------------------------------

describe('serializeToolsMetadata', () => {
  it('keeps only id, name and the approval and suspend flags', () => {
    const tools = {
      search: {
        id: 'search-tool',
        description: 'Search tool',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
        requireApproval: true,
        hasSuspendSchema: true,
        execute: async () => '',
      } as any,
      calc: {
        description: 'Calc tool',
        parameters: { jsonSchema: { type: 'object' } },
        execute: async () => '',
      } as any,
    };
    const result = serializeToolsMetadata(tools);
    expect(result).toEqual([
      { id: 'search-tool', name: 'search', requireApproval: true, hasSuspendSchema: true },
      { id: 'calc', name: 'calc', requireApproval: undefined, hasSuspendSchema: undefined },
    ]);
  });

  it('returns empty array for empty tools record', () => {
    expect(serializeToolsMetadata({})).toEqual([]);
  });
});
