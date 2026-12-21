import { describe, expectTypeOf, it } from 'vitest';
import type { SpanRecord } from '../storage/domains/observability/tracing';
import { describeSpanError, describeSpanInput, describeSpanOutput, isSpanRecordOfType } from './span-record';
import type {
  AgentRunInput,
  AgentRunResult,
  AgentRunResumeInput,
  InterruptedSpanOutput,
  ModelGenerationInput,
  ModelGenerationResult,
  ModelStepInput,
  ModelStepOutput,
  ModelStepResult,
  ProcessorMessageSummary,
  ProcessorRunInput,
  ProcessorRunInputByPhase,
  ProcessorRunOutput,
  ProcessorRunOutputByPhase,
  ProcessorSpanPayloadPhase,
  SpanErrorInfo,
  UsageStats,
} from './types';
import { SpanType } from './types';

describe('isSpanRecordOfType types', () => {
  it('types the payload fields of the narrowed record', () => {
    const span = {} as SpanRecord;

    // Before narrowing the payload fields are untyped.
    expectTypeOf(span.input).toEqualTypeOf<unknown>();
    expectTypeOf(span.attributes).toEqualTypeOf<Record<string, unknown> | null | undefined>();

    if (isSpanRecordOfType(span, SpanType.MODEL_GENERATION)) {
      expectTypeOf(span.spanType).toEqualTypeOf<SpanType.MODEL_GENERATION>();
      expectTypeOf(span.input).toEqualTypeOf<ModelGenerationInput | null | undefined>();
      expectTypeOf(span.attributes?.usage).toEqualTypeOf<UsageStats | undefined>();
    }

    if (isSpanRecordOfType(span, SpanType.AGENT_RUN)) {
      expectTypeOf(span.input).toEqualTypeOf<AgentRunInput | null | undefined>();
    }

    if (isSpanRecordOfType(span, SpanType.MODEL_STEP)) {
      expectTypeOf(span.input).toEqualTypeOf<ModelStepInput | null | undefined>();
      expectTypeOf(span.output).toEqualTypeOf<ModelStepOutput | null | undefined>();
    }

    if (isSpanRecordOfType(span, SpanType.MODEL_INFERENCE)) {
      expectTypeOf(span.input).toEqualTypeOf<ModelStepInput | null | undefined>();
      expectTypeOf(span.output).toEqualTypeOf<ModelStepResult | null | undefined>();
    }

    if (isSpanRecordOfType(span, SpanType.TOOL_CALL)) {
      // Span types without a mapped payload keep `any`, exactly as before.
      expectTypeOf(span.input).toBeAny();
      expectTypeOf(span.output).toBeAny();
      expectTypeOf(span.attributes?.success).toEqualTypeOf<boolean | undefined>();
    }

    if (isSpanRecordOfType(span, [SpanType.MODEL_GENERATION, SpanType.MODEL_STEP] as const)) {
      expectTypeOf(span.attributes?.finishReason).toEqualTypeOf<string | undefined>();
      // The narrowed record is a union, so `spanType` keeps discriminating.
      if (span.spanType === SpanType.MODEL_STEP) {
        expectTypeOf(span.output).toEqualTypeOf<ModelStepOutput | null | undefined>();
      }
    }
  });
});

describe('describeSpan* types', () => {
  it('narrows the tagged payload on its type field', () => {
    const span = {} as SpanRecord;
    const input = describeSpanInput(span);
    const output = describeSpanOutput(span);

    expectTypeOf(describeSpanError(span)).toEqualTypeOf<SpanErrorInfo | undefined>();

    if (input?.type === 'text') expectTypeOf(input.value).toEqualTypeOf<string>();
    if (input?.type === 'agent-run-resume') expectTypeOf(input.value).toEqualTypeOf<AgentRunResumeInput>();
    if (input?.type === 'json') expectTypeOf(input.value).toEqualTypeOf<unknown>();

    if (output?.type === 'interrupted') expectTypeOf(output.value).toEqualTypeOf<InterruptedSpanOutput>();
    if (output?.type === 'agent-run-result') expectTypeOf(output.value).toEqualTypeOf<AgentRunResult>();
    if (output?.type === 'model-generation-result') expectTypeOf(output.value).toEqualTypeOf<ModelGenerationResult>();
    if (output?.type === 'model-step-result') expectTypeOf(output.value).toEqualTypeOf<ModelStepResult>();
  });
});

describe('processor span payload types', () => {
  it('narrows a processor payload on the phase the span recorded', () => {
    const input = describeSpanInput({} as SpanRecord);
    const output = describeSpanOutput({} as SpanRecord);

    if (input?.type === 'processor') {
      expectTypeOf(input.value.phase).toEqualTypeOf<ProcessorSpanPayloadPhase>();
      expectTypeOf(input.value.phaseLabel).toEqualTypeOf<string>();
      expectTypeOf(input.value.data).toEqualTypeOf<ProcessorRunInput>();
      if (input.value.phase === 'outputStream') {
        expectTypeOf(input.value.data.totalChunks).toEqualTypeOf<number>();
        expectTypeOf(input.value.data).toEqualTypeOf<ProcessorRunInputByPhase['outputStream']>();
      }
      if (input.value.phase === 'requestError') {
        expectTypeOf(input.value.data.error).toEqualTypeOf<string>();
      }
      if (input.value.phase === 'input') {
        expectTypeOf(input.value.data.messageSummary).toEqualTypeOf<ProcessorMessageSummary | undefined>();
      }
      if (input.value.phase === 'llmRequest') {
        expectTypeOf(input.value.data.promptSummary).toEqualTypeOf<ProcessorMessageSummary | undefined>();
      }
    }

    if (output?.type === 'processor') {
      expectTypeOf(output.value.data).toEqualTypeOf<ProcessorRunOutput>();
      if (output.value.phase === 'outputStream') {
        expectTypeOf(output.value.data.accumulatedText).toEqualTypeOf<string | undefined>();
        expectTypeOf(output.value.data).toEqualTypeOf<ProcessorRunOutputByPhase['outputStream']>();
      }
    }
  });

  it('keeps processor payloads unmapped, narrowing them by phase instead', () => {
    const span = {} as SpanRecord;

    if (isSpanRecordOfType(span, SpanType.PROCESSOR_RUN)) {
      // Unmapped on purpose: three executors record different processor shapes,
      // so the payload stays `any` and the phase narrows it at read time.
      expectTypeOf(span.input).toBeAny();
      expectTypeOf(span.output).toBeAny();
      expectTypeOf(span.attributes?.processorPhase).toEqualTypeOf<ProcessorSpanPayloadPhase | undefined>();
    }
  });

  it('keeps the two output hooks apart in the phase union', () => {
    expectTypeOf<'outputStream' | 'outputResult'>().toExtend<ProcessorSpanPayloadPhase>();
    // The declaration phase collapses them; the recorded phase must not.
    expectTypeOf<'output'>().not.toExtend<ProcessorSpanPayloadPhase>();
  });
});
