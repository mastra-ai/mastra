import { SpanType } from '@mastra/core/observability';
import { describe, expect, it } from 'vitest';
import { getSpanOutcome, getSystemPromptChanges } from '../span-outcome.utils';
import {
  agentRunAbortedSpan,
  agentRunTripwireSpan,
  errorSpan,
  makeSpan,
  modelGenerationSpan,
  processorClearedMessagesSpan,
  processorInputSpan,
  processorOutputStreamSpan,
  processorSystemMutationSpan,
  processorToolResultSpan,
  processorTripwireSpan,
  toolCallSpan,
  workflowStepSpan,
} from '../span-payload/__tests__/fixtures/span-payloads';
import { getPromptChanges } from '../span-prompt-impact';

const conversation = {
  messages: [{ role: 'user', content: 'What is the weather in Paris?' }],
  systemMessages: [{ role: 'system', content: 'You are a weather assistant.' }],
  stepNumber: 0,
  retryCount: 0,
};

describe('getSpanOutcome', () => {
  describe('pipeline spans lead with what they changed, and fold their payloads', () => {
    it('counts the messages a memory recall brought back', () => {
      const span = makeSpan({
        spanType: SpanType.MEMORY_OPERATION,
        name: 'memory: recall',
        entityName: 'Observational Memory',
        attributes: {
          operationType: 'recall',
          processorPhase: 'input',
          processorExecutor: 'workflow',
          processorIndex: 0,
          messageListMutations: [
            { type: 'add', source: 'memory', count: 2 },
            { type: 'clear', source: 'input', count: 1 },
          ],
        },
        input: conversation,
        output: conversation,
      });

      expect(getSpanOutcome(span)).toEqual({
        headline: 'Observational Memory loaded 2 earlier messages from memory into the conversation',
        tone: 'change',
        evidence: 'changes',
      });
    });

    it('says so when memory had nothing to recall', () => {
      const span = makeSpan({
        spanType: SpanType.MEMORY_OPERATION,
        attributes: { operationType: 'recall', processorPhase: 'input', messageListMutations: [] },
        input: conversation,
        output: conversation,
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'Memory loaded no earlier messages from memory into the conversation',
        tone: 'neutral',
      });
    });

    it('counts the messages a memory save persisted', () => {
      const span = makeSpan({
        spanType: SpanType.MEMORY_OPERATION,
        attributes: { operationType: 'save', processorPhase: 'outputResult' },
        output: { messages: [{ role: 'user' }, { role: 'assistant' }] },
      });

      expect(getSpanOutcome(span)).toMatchObject({ headline: 'Memory saved 2 messages from this turn to memory' });
    });

    it('names the workspace whose instructions were mounted', () => {
      const span = makeSpan({
        spanType: SpanType.WORKSPACE_ACTION,
        attributes: {
          category: 'mount',
          processorPhase: 'inputStep',
          workspaceName: 'chef-workspace',
          success: true,
          messageListMutations: [{ type: 'addSystem', tag: 'workspace', message: 'Use the kitchen tools.' }],
        },
        input: conversation,
        output: {},
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'The workspace added the chef-workspace workspace instructions to the system prompt',
        tone: 'change',
      });
    });

    it('counts the skills a skill action injected', () => {
      const span = makeSpan({
        spanType: SpanType.SKILL_ACTION,
        attributes: {
          operation: 'inject',
          processorPhase: 'inputStep',
          skillCount: 3,
          messageListMutations: [{ type: 'addSystem', tag: 'skills' }],
        },
        output: {},
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'The skills processor added the list of 3 available skills to the system prompt',
        tone: 'change',
      });
    });

    it('describes message list mutations of a generic processor', () => {
      expect(getSpanOutcome({ ...processorSystemMutationSpan, entityName: 'tone-guide' })).toMatchObject({
        headline: 'tone-guide added 1 message to the system prompt',
      });
      expect(getSpanOutcome({ ...processorClearedMessagesSpan, entityName: 'reset' })).toMatchObject({
        headline: 'reset removed 4 messages from the conversation',
      });
    });

    it('says a processor passed the request through when it changed nothing', () => {
      const span = makeSpan({
        spanType: SpanType.PROCESSOR_RUN,
        entityName: 'provider-history-compat',
        attributes: { processorPhase: 'llmRequest', processorExecutor: 'workflow', processorIndex: 0 },
        input: conversation,
        output: { shortCircuited: false },
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'provider-history-compat left the system prompt and the conversation unchanged',
        tone: 'neutral',
      });
      expect(getSpanOutcome(processorToolResultSpan)).toMatchObject({
        headline: 'The processor left the system prompt and the conversation unchanged',
      });
    });

    it('warns when a processor short-circuited the request', () => {
      const span = makeSpan({
        spanType: SpanType.PROCESSOR_RUN,
        entityName: 'response-cache',
        attributes: { processorPhase: 'llmRequest' },
        output: { shortCircuited: true },
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'response-cache returned a response itself, so the model was not called',
        tone: 'warning',
      });
    });

    it('names what a processor added to the system prompt without recording a mutation', () => {
      const span = makeSpan({
        spanType: SpanType.PROCESSOR_RUN,
        entityName: 'task-state',
        attributes: { processorPhase: 'input' },
        input: conversation,
        output: {
          systemMessages: [...conversation.systemMessages, { role: 'system', content: 'Task list state may appear.' }],
        },
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'task-state added 1 message to the system prompt',
        tone: 'change',
        evidence: 'changes',
      });
      expect(getSystemPromptChanges(span)).toEqual({
        added: [{ role: 'system', content: 'Task list state may appear.' }],
        removed: [],
      });
    });

    it('diffs the system prompt against the list recorded in the output when the input only summarizes it', () => {
      const added = { role: 'system', content: 'Task list state may appear.' };
      const span = makeSpan({
        spanType: SpanType.PROCESSOR_RUN,
        entityName: 'task-state',
        attributes: { processorPhase: 'input' },
        input: {
          messageSummary: { count: 1, roles: ['user'], latest: 'What is the weather in Paris?', systemCount: 1 },
        },
        output: {
          systemMessages: [...conversation.systemMessages, added],
          previousSystemMessages: conversation.systemMessages,
        },
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'task-state added 1 message to the system prompt',
        tone: 'change',
        evidence: 'changes',
      });
      expect(getSystemPromptChanges(span)).toEqual({ added: [added], removed: [] });
      expect(getPromptChanges(span)).toEqual([{ type: 'addSystem', message: added }]);
    });

    it('does not read a returned system prompt as an edit when the span recorded none it received', () => {
      const span = makeSpan({
        spanType: SpanType.PROCESSOR_RUN,
        entityName: 'noop-out',
        attributes: { processorPhase: 'outputResult', processorExecutor: 'workflow' },
        input: { messageSummary: { count: 2, roles: ['user', 'assistant'], latest: 'Sunny.' } },
        output: { systemMessages: conversation.systemMessages },
      });

      expect(getSystemPromptChanges(span)).toEqual({ added: [], removed: [] });
      expect(getPromptChanges(span)).toEqual([]);
      expect(getSpanOutcome(span)?.headline).not.toContain('added');
    });

    it('names both sides when a processor replaced a system message', () => {
      const span = makeSpan({
        spanType: SpanType.PROCESSOR_RUN,
        entityName: 'language',
        attributes: { processorPhase: 'input' },
        input: conversation,
        output: { ...conversation, systemMessages: [{ role: 'system', content: 'Answer in French.' }] },
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'language added 1 message to the system prompt, removed 1 message from the system prompt',
        evidence: 'changes',
      });
    });

    it('shows the output of a processor whose output is not a message list', () => {
      expect(getSpanOutcome(processorOutputStreamSpan)).toMatchObject({
        headline: 'The processor returned a result and left the system prompt and the conversation unchanged',
        evidence: 'output',
      });
    });

    it('says a processor aborted the run, leaving the reason to the processor facts under it', () => {
      const outcome = getSpanOutcome(processorTripwireSpan);
      expect(outcome).toMatchObject({
        headline: 'prompt-guard stopped the run',
        tone: 'error',
        evidence: undefined,
      });
      expect(outcome?.detail).toBeUndefined();
    });
  });

  describe('spans that produce something lead with what they produced', () => {
    it('leads with the reply and names the tools called on the way to it', () => {
      expect(getSpanOutcome(modelGenerationSpan)).toEqual({
        headline: 'gpt-4o called getWeather, then wrote the answer',
        detail: 'It is sunny in Paris.',
        tone: 'success',
        evidence: 'toolCalls',
      });
    });

    it('leads with the output of a model that called only tools the chat never draws', () => {
      const span = makeSpan({
        spanType: SpanType.MODEL_STEP,
        attributes: { model: 'gpt-5-mini' },
        output: { text: 'Done.', toolCalls: [{ toolName: 'task_write', toolCallId: 'call_1', args: { tasks: [] } }] },
      });
      expect(getSpanOutcome(span)?.evidence).toBe('output');
    });

    it('names the tools a step called when it has no reply yet', () => {
      const span = makeSpan({
        spanType: SpanType.MODEL_STEP,
        attributes: { model: 'gpt-5-mini' },
        output: {
          text: '',
          toolCalls: [{ toolName: 'weatherInfo', toolCallId: 'call_1', args: { location: 'Paris' } }],
        },
      });
      expect(getSpanOutcome(span)).toMatchObject({ headline: 'gpt-5-mini asked to call weatherInfo', tone: 'success' });
    });

    it.each([
      [['weatherInfo', 'weatherInfo', 'weatherInfo'], 'gpt-5-mini called weatherInfo 3 times, then wrote the answer'],
      [['weatherInfo', 'search'], 'gpt-5-mini called weatherInfo and search, then wrote the answer'],
      [['weatherInfo', 'weatherInfo', 'search'], 'gpt-5-mini called 3 tools, then wrote the answer'],
      [['a', 'b', 'c', 'd', 'e'], 'gpt-5-mini called 5 tools, then wrote the answer'],
      [['weatherInfo', 'task_write', 'updateWorkingMemory'], 'gpt-5-mini called weatherInfo, then wrote the answer'],
    ])('summarises the tool calls made across steps: %j', (names, headline) => {
      const span = makeSpan({
        spanType: SpanType.MODEL_GENERATION,
        attributes: { model: 'gpt-5-mini' },
        output: {
          text: 'Done.',
          toolCalls: names.map((toolName, index) => ({ toolName, toolCallId: `call_${index}`, args: {} })),
        },
      });
      expect(getSpanOutcome(span)?.headline).toBe(headline);
    });

    it('counts the calls of a step that has no reply yet', () => {
      const span = makeSpan({
        spanType: SpanType.MODEL_STEP,
        output: {
          text: '',
          toolCalls: ['a', 'b', 'c'].map((toolName, index) => ({ toolName, toolCallId: `call_${index}`, args: {} })),
        },
      });
      expect(getSpanOutcome(span)?.headline).toBe('The model asked to call 3 tools');
    });

    it('keeps a follow-up user request in the agent run headline', () => {
      const span = makeSpan({
        spanType: SpanType.AGENT_RUN,
        entityName: 'finance-agent',
        input: [
          { role: 'user', content: 'Initial question' },
          { role: 'assistant', content: 'How can I help?' },
          { role: 'user', content: 'Summarize the invoices' },
        ],
        output: { text: 'Here is the invoice summary.' },
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'finance-agent answered “Initial question; Summarize the invoices”',
        detail: 'Here is the invoice summary.',
        tone: 'success',
      });
    });

    it('warns when a model stopped at the token limit', () => {
      const span = makeSpan({
        spanType: SpanType.MODEL_GENERATION,
        attributes: { model: 'gpt-5-mini', finishReason: 'length' },
        output: { text: 'The answer is' },
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'gpt-5-mini hit its output token limit, so the answer is cut off',
        tone: 'warning',
      });
    });

    it('previews the arguments and result of a tool call', () => {
      expect(getSpanOutcome({ ...toolCallSpan, entityName: 'getWeather' })).toEqual({
        headline: 'getWeather ran with city: Paris, units: metric and returned a result',
        detail: 'temperature: 21, condition: sunny, humidity: 40',
        tone: 'success',
        evidence: 'output',
      });
    });

    it('quotes the agent reply', () => {
      const span = makeSpan({
        spanType: SpanType.AGENT_RUN,
        entityName: 'weather-agent',
        input: [{ role: 'user', content: 'What is the weather in Paris?' }],
        output: { text: 'It is 16°C and overcast in Paris.\n\nAnything else?' },
      });

      expect(getSpanOutcome(span)).toMatchObject({
        headline: 'weather-agent answered “What is the weather in Paris?”',
        detail: 'It is 16°C and overcast in Paris.',
        tone: 'success',
      });
    });

    it('names the processor that blocked an agent run', () => {
      expect(getSpanOutcome(agentRunTripwireSpan)).toMatchObject({
        headline: 'prompt-guard blocked the run before the agent could answer',
        detail: 'Prompt injection detected',
        tone: 'error',
      });
    });

    it('warns when an agent run was aborted', () => {
      expect(getSpanOutcome(agentRunAbortedSpan)).toMatchObject({
        headline: 'The run was aborted before the agent finished',
        detail: 'Client disconnected',
        tone: 'warning',
      });
    });

    it('previews what a chunk streamed', () => {
      const text = makeSpan({
        spanType: SpanType.MODEL_CHUNK,
        attributes: { chunkType: 'text' },
        output: { text: 'Overcast, 16°C' },
      });
      const toolCall = makeSpan({
        spanType: SpanType.MODEL_CHUNK,
        attributes: { chunkType: 'tool-call' },
        output: { toolName: 'weatherInfo', toolCallId: 'call-1', toolInput: { location: 'Paris' } },
      });

      expect(getSpanOutcome(text)).toMatchObject({ headline: 'Streamed part of the answer', detail: 'Overcast, 16°C' });
      expect(getSpanOutcome(toolCall)).toMatchObject({ headline: 'Streamed the request to call weatherInfo' });
    });
  });

  it('leads a failed span with its failure, leaving the message to the error under it', () => {
    expect(getSpanOutcome(errorSpan)).toMatchObject({ headline: 'getWeather failed', tone: 'error' });
    expect(getSpanOutcome(errorSpan)?.detail).toBeUndefined();
  });

  it('has no outcome for spans it cannot describe', () => {
    expect(getSpanOutcome(workflowStepSpan)).toBeUndefined();
  });
});
