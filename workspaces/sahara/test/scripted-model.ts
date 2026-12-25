// A language model that plays a script, for driving a Mastra agent with no
// model behind it: each turn it makes the script's next tool call, built from
// what the earlier calls answered, and once the script is played it answers
// in words. It is the AI SDK's MockLanguageModelV2, so the agent drives it as
// it drives any model, through `doStream` or `doGenerate`.
//
// A tool that failed ends the script at once, with an answer that says which
// step failed and why, and nothing after it is called.
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';

type CallOptions = Parameters<MockLanguageModelV2['doStream']>[0];
type StreamResult = Awaited<ReturnType<MockLanguageModelV2['doStream']>>;
type GenerateResult = Awaited<ReturnType<MockLanguageModelV2['doGenerate']>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never;
type Message = CallOptions['prompt'][number];
type ToolMessage = Extract<Message, { role: 'tool' }>;
type ToolResult = ToolMessage['content'][number];

/** What a tool answered, as the model was shown it. */
export type Answer = ToolResult['output'];

/** One tool call of a script. */
export interface Step {
  /** The step's name, by which later steps and the test find its answer. */
  name: string;
  /** The tool to call, by the name the agent offers it under. */
  tool: string;
  /** The call's input, from the answers of the steps before it. */
  input(answers: ReadonlyMap<string, Answer>): Record<string, unknown>;
}

/** A model that plays `steps` in order, then answers `done` in words. */
export class ScriptedModel extends MockLanguageModelV2 {
  readonly steps: readonly Step[];
  /** Each step's answer, by the step's name, as far as the script has got. */
  readonly answers = new Map<string, Answer>();
  /** The step that failed and what it answered, once one has. */
  failed: { step: string; answer: Answer } | undefined;
  /** The tools the agent offered, by name, on the first turn. */
  offered: string[] | undefined;
  /** How long each step took, from its call to the turn that saw its answer, by the step's name. */
  readonly took = new Map<string, number>();
  readonly #called = new Map<string, number>();

  constructor(steps: readonly Step[], done: string) {
    super({ provider: 'sahara-test', modelId: 'scripted' });
    this.steps = steps;
    const turn = (options: CallOptions): { parts: StreamPart[]; generated: GenerateResult } =>
      this.#turn(options, done);
    this.doStream = async options => ({ stream: convertArrayToReadableStream(turn(options).parts) });
    this.doGenerate = async options => turn(options).generated;
  }

  #turn(options: CallOptions, done: string): { parts: StreamPart[]; generated: GenerateResult } {
    this.offered ??= (options.tools ?? []).map(tool => tool.name);
    // What each call answered, by the step its call id names.
    for (const message of options.prompt) {
      if (message.role !== 'tool') {
        continue;
      }
      for (const part of message.content) {
        const index = Number(/^step-(\d+)$/.exec(part.toolCallId)?.[1]);
        const step = this.steps[index];
        if (step === undefined || this.answers.has(step.name)) {
          continue;
        }
        this.answers.set(step.name, part.output);
        this.took.set(step.name, Date.now() - (this.#called.get(step.name) ?? Date.now()));
        if (this.failed === undefined && (part.output.type === 'error-text' || part.output.type === 'error-json')) {
          this.failed = { step: step.name, answer: part.output };
        }
      }
    }
    const next = this.steps.findIndex(step => !this.answers.has(step.name));
    if (this.failed !== undefined) {
      return words(`Step ${this.failed.step} failed: ${JSON.stringify(this.failed.answer.value)}`);
    }
    const step = next === -1 ? undefined : this.steps[next];
    if (step === undefined) {
      return words(done);
    }
    if (!this.offered.includes(step.tool)) {
      this.failed = { step: step.name, answer: { type: 'error-text', value: `the agent offers no tool ${step.tool}` } };
      return words(`Step ${step.name} failed: the agent offers no tool ${step.tool}`);
    }
    this.#called.set(step.name, Date.now());
    return call(`step-${next}`, step.tool, step.input(this.answers));
  }
}

const USAGE = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

function words(text: string): { parts: StreamPart[]; generated: GenerateResult } {
  return {
    parts: [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'text' },
      { type: 'text-delta', id: 'text', delta: text },
      { type: 'text-end', id: 'text' },
      { type: 'finish', finishReason: 'stop', usage: USAGE },
    ],
    generated: { content: [{ type: 'text', text }], finishReason: 'stop', usage: USAGE, warnings: [] },
  };
}

function call(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
): { parts: StreamPart[]; generated: GenerateResult } {
  const json = JSON.stringify(input);
  return {
    parts: [
      { type: 'stream-start', warnings: [] },
      { type: 'tool-call', toolCallId, toolName, input: json },
      { type: 'finish', finishReason: 'tool-calls', usage: USAGE },
    ],
    generated: {
      content: [{ type: 'tool-call', toolCallId, toolName, input: json }],
      finishReason: 'tool-calls',
      usage: USAGE,
      warnings: [],
    },
  };
}

/** An answer as text: a text answer as it is, any other as its JSON. */
export function textOf(answer: Answer | undefined): string {
  if (answer === undefined) {
    return '';
  }
  return typeof answer.value === 'string' ? answer.value : JSON.stringify(answer.value);
}

/** An answer's JSON value, for a tool that answers with an object. */
export function jsonOf(answer: Answer | undefined): Record<string, unknown> {
  if (
    answer?.type !== 'json' ||
    typeof answer.value !== 'object' ||
    answer.value === null ||
    Array.isArray(answer.value)
  ) {
    throw new Error(`not an object: ${textOf(answer)}`);
  }
  return answer.value;
}
