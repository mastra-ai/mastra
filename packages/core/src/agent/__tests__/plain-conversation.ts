/** A conversation with a plain agent on one server or several, for tests of who has its thread. */
import { EventEmitter } from 'node:events';
import { expect, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '../../test-utils/llm-mock';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import type { AgentConfig } from '../types';

export const memory = { thread: 'shared-thread', resource: 'team' };
export const target = { threadId: memory.thread, resourceId: memory.resource };
/** Shorter than the 15 s after which a waiting turn looks at the thread without having heard of anything. */
export const SOON = { timeout: 8_000 };

export const instances: Mastra[] = [];
/** Call it in `afterEach`. */
export async function stopServers() {
  vi.restoreAllMocks();
  for (const mastra of instances.splice(0)) await mastra.shutdown().catch(() => {});
}

/** Stays in this process, but says it reaches others, as Redis does. */
class ReplicaBus extends EventEmitterPubSub {
  override get deliversAcrossProcesses() {
    return true;
  }
}

/** Storage that looks shared between servers. A real in-memory store never is. */
export function sharedStorage() {
  const storage = new InMemoryStore();
  Object.defineProperty(storage.stores.memory, '__inMemoryDb', { value: undefined });
  Object.defineProperty(storage.stores.memory, 'pendingSignalsSharedAcrossProcesses', { value: true });
  Object.defineProperty(storage.stores.workflows, '__inMemoryDb', { value: undefined });
  return storage;
}

/** In one process, but every call takes a few milliseconds, as with a database. */
export function slowStorage() {
  const storage = new InMemoryStore();
  for (const store of [storage.stores.memory, storage.stores.workflows] as any[]) {
    for (let proto = Object.getPrototypeOf(store); proto && proto !== Object.prototype;) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        const { value } = Object.getOwnPropertyDescriptor(proto, name)!;
        if (value?.constructor?.name !== 'AsyncFunction' || Object.hasOwn(store, name)) continue;
        store[name] = async (...args: unknown[]) => {
          await new Promise(resolve => setTimeout(resolve, 4));
          return value.apply(store, args);
        };
      }
      proto = Object.getPrototypeOf(proto);
    }
  }
  return storage;
}

/** One conversation. Every server started for it runs the same agent. */
export class Conversation {
  /** Each model call, as "<server>: <what the user asked last>". */
  readonly calls: string[] = [];
  readonly prompts: string[] = [];
  readonly buses: EventEmitterPubSub[] = [];
  readonly #events = new EventEmitter();
  readonly #gates = new Map<string, Promise<void>>();

  constructor(readonly storage = sharedStorage()) {}

  /** Keeps the model busy with the message `asked` until the returned function is called. */
  hold(asked: string) {
    let release!: () => void;
    const opened = new Promise<void>(resolve => (release = resolve));
    this.#gates.set(asked, opened);
    return Object.assign(release, { opened });
  }

  /**
   * The model answers "reply to X" to a message "X", calls the tool `pay` first when X starts with "pay", and fails
   * when X is "fail".
   */
  server(
    label: string,
    config: Partial<AgentConfig<any, any, any>> = {},
    pubsub: EventEmitterPubSub = new ReplicaBus(this.#events),
  ) {
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    /** What `generate()` calls. */
    const doGenerate = async (options: Parameters<typeof doStream>[0]) => {
      const content: unknown[] = [];
      let finishReason = 'stop';
      for await (const chunk of (await doStream(options)).stream as AsyncIterable<any>) {
        if (chunk.type === 'text-delta') content.push({ type: 'text', text: chunk.delta });
        if (chunk.type === 'tool-call') content.push(chunk);
        if (chunk.type === 'finish') finishReason = chunk.finishReason;
      }
      return { content, finishReason, usage, warnings: [], rawCall: { rawPrompt: null, rawSettings: {} } };
    };
    const doStream = async ({ prompt }: { prompt: { role: string; content: unknown }[] }) => {
      const users = prompt.filter(message => message.role === 'user');
      const asked = JSON.stringify(users.at(-1)?.content).match(/"text":"([^"]*)"/)![1]!;
      const pays = asked.startsWith('pay') && prompt.at(-1)?.role !== 'tool';
      this.calls.push(`${label}: ${asked}`);
      this.prompts.push(JSON.stringify(prompt));
      if (asked === 'fail') throw new Error('model down');
      const toolCall = { type: 'tool-call', toolCallId: `call-${asked}`, toolName: 'pay', input: '{}' };
      const text = [
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: `reply to ${asked}` },
        { type: 'text-end', id: 't' },
      ];
      const gate = this.#gates.get(asked);
      const chunks = [
        { type: 'stream-start', warnings: [] },
        ...(pays ? [toolCall] : text),
        { type: 'finish', finishReason: pays ? 'tool-calls' : 'stop', usage },
      ];
      const stream = simulateReadableStream({ chunks }).pipeThrough(
        new TransformStream({
          async transform(chunk: { type: string }, controller) {
            if (chunk.type === 'finish') await gate;
            controller.enqueue(chunk);
          },
        }),
      );
      return { rawCall: { rawPrompt: null, rawSettings: {} }, warnings: [], stream };
    };
    const pay = createTool({
      id: 'pay',
      description: 'pay',
      inputSchema: z.object({}),
      requireApproval: true,
      execute: async () => ({ paid: true }),
    });
    const defaults: AgentConfig<any, any, any> = {
      id: 'support',
      name: 'support',
      instructions: 'Answer.',
      model: new MastraLanguageModelV2Mock({ doStream, doGenerate } as never),
      tools: { pay },
      memory: new MockMemory({ storage: this.storage, options: { lastMessages: 20 } }),
    };
    const agent = new Agent<any, any, any>(Object.assign(defaults, config) as never);
    this.buses.push(pubsub);
    const mastra = new Mastra({ logger: false, agents: { support: agent }, storage: this.storage, pubsub });
    instances.push(mastra);
    return mastra.getAgent('support');
  }

  async holder() {
    return (await this.storage.getStore('memory'))!.getSignalRun({ threadId: memory.thread });
  }

  async isClaimed(runId: string) {
    return (await (await this.storage.getStore('workflows'))!.getRunOwnership({ runId }))?.live === true;
  }

  async savedTexts() {
    const { messages } = await (await this.storage.getStore('memory'))!.listMessages({ threadId: memory.thread });
    return messages.map(message => message.content.parts.map(part => (part.type === 'text' ? part.text : '')).join(''));
  }

  async waitUntilAsked(call: string) {
    await expect.poll(() => this.calls, SOON).toContain(call);
  }
}

type Reply = Awaited<ReturnType<Agent['stream']>>;

export async function readAll(reply: Reply) {
  let text = '';
  for await (const chunk of reply.fullStream) if (chunk.type === 'text-delta') text += chunk.payload.text;
  return text;
}

/** From then on, a message sent to the reply waits for its end. Before, it interrupts the model call. */
export async function untilFirstText(reply: Reply) {
  for await (const chunk of reply.fullStream) if (chunk.type === 'text-delta') return;
}

/** Sends a message whose reply stops at the approval of `pay`. */
export async function askToPay(agent: Agent<any, any, any>, message = 'pay') {
  const reply = await agent.stream(message, { memory });
  await readAll(reply);
  return { runId: reply.runId, toolCallId: `call-${message}`, memory };
}
