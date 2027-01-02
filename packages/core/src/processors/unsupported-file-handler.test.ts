import { createHash } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic-v5';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { APICallError, UnsupportedFunctionalityError } from '@ai-sdk/provider-v5';
import type { LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';

import { Agent } from '../agent';
import { createDurableAgent } from '../agent/durable/create-durable-agent';
import { EventEmitterPubSub } from '../events/event-emitter';
import { Mastra } from '../mastra';
import { MockMemory } from '../memory/mock';
import { InMemoryStore } from '../storage';
import { createTool } from '../tools';
import type { SandboxFileInput, WorkspaceSandbox } from '../workspace/sandbox/sandbox';
import { Workspace } from '../workspace/workspace';
import type { WorkspaceSandboxResolver } from '../workspace/workspace';

const MEMORY = { thread: 'unsupported-file-thread', resource: 'unsupported-file-resource' };
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

type Rejection = (prompt: LanguageModelV2Prompt) => Error | undefined;

const userFileParts = (prompt: LanguageModelV2Prompt) =>
  prompt.flatMap(message => (message.role === 'user' ? message.content : [])).filter(part => part.type === 'file');
const userTexts = (prompt: LanguageModelV2Prompt) =>
  prompt
    .flatMap(message => (message.role === 'user' ? message.content : []))
    .flatMap(part => (part.type === 'text' ? [part.text] : []));

/** Rejects, like the OpenAI and Anthropic SDKs do before sending, any prompt holding a file of these types. */
const rejectsTypes =
  (...mediaTypes: string[]): Rejection =>
  prompt => {
    const rejected = userFileParts(prompt).find(part => mediaTypes.includes(part.mediaType));
    return rejected
      ? new UnsupportedFunctionalityError({ functionality: `file part media type ${rejected.mediaType}` })
      : undefined;
  };

function createModel(reject: Rejection) {
  const prompts: LanguageModelV2Prompt[] = [];
  const check = (prompt: LanguageModelV2Prompt) => {
    prompts.push(prompt);
    const error = reject(prompt);
    if (error) throw error;
  };
  const model = new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => {
      check(prompt);
      return { content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage, warnings: [] };
    },
    doStream: async ({ prompt }) => {
      check(prompt);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            controller.enqueue({ type: 'text-start', id: 'text-1' });
            controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'ok' });
            controller.enqueue({ type: 'text-end', id: 'text-1' });
            controller.enqueue({ type: 'finish', finishReason: 'stop', usage });
            controller.close();
          },
        }),
      };
    },
  });
  return { model, prompts };
}

/** Sandbox double with the `writeFiles` fast path; records every write. */
function createFakeSandbox(overrides: Partial<Pick<WorkspaceSandbox, 'writeFiles'>> = {}) {
  const writes: SandboxFileInput[][] = [];
  const sandbox = {
    id: 'fake-sandbox',
    name: 'Fake Sandbox',
    provider: 'fake',
    status: 'running',
    snapshot: async () => {},
    writeFiles: async (files: SandboxFileInput[]) => {
      writes.push(files);
    },
    executeCommand: async () => ({ success: true, exitCode: 0, stdout: '', stderr: '', executionTimeMs: 0 }),
    ...overrides,
  } as unknown as WorkspaceSandbox;
  return { sandbox, writes };
}

function createAgent(
  reject: Rejection,
  options: { errorProcessorDefaults?: false; sandbox?: WorkspaceSandbox | WorkspaceSandboxResolver } = {},
) {
  const { model, prompts } = createModel(reject);
  const memory = new MockMemory();
  const { sandbox, ...agentOptions } = options;
  const agent = new Agent({
    id: 'unsupported-file-agent',
    name: 'unsupported-file-agent',
    instructions: 'Answer briefly.',
    model,
    memory,
    ...(sandbox ? { workspace: new Workspace({ sandbox }) } : {}),
    ...agentOptions,
  });
  const recall = async () => (await memory.recall({ threadId: MEMORY.thread, resourceId: MEMORY.resource })).messages;
  return { agent, prompts, memory, recall };
}

/** The 8-byte signature of a PNG file, so the image passes Mastra's check of image content. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const file = (bytes: string | Buffer, filename: string | undefined, mediaType: string) => ({
  type: 'file' as const,
  data: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
  mediaType,
  ...(filename ? { filename } : {}),
});
const turnWith = (...files: Array<ReturnType<typeof file>>) => [
  { role: 'user' as const, content: [{ type: 'text' as const, text: 'Read these' }, ...files] },
];

/** The placeholder Mastra also uses for an attachment it can't use; a file without a name shows its type. */
const unsentNote = (name: string) => `[Attachment unavailable: ${name}]`;

const run = async (agent: Agent, mode: 'generate' | 'stream', input: Parameters<Agent['generate']>[0]) => {
  if (mode === 'generate') return (await agent.generate(input, { memory: MEMORY })).text;
  const output = await agent.stream(input, { memory: MEMORY });
  return (await output.getFullOutput()).text;
};

describe('UnsupportedFileHandler, a default error processor of every agent', () => {
  describe.each(['generate', 'stream'] as const)('with %s()', mode => {
    it('replaces a file the model rejects with a note, and calls the model again', async () => {
      const { agent, prompts } = createAgent(rejectsTypes(XLSX));

      const text = await run(agent, mode, turnWith(file('PK workbook', 'leads.xlsx', XLSX)));

      expect(text).toBe('ok');
      expect(prompts).toHaveLength(2);
      expect(userFileParts(prompts[0]!)).toMatchObject([{ mediaType: XLSX, filename: 'leads.xlsx' }]);
      expect(userFileParts(prompts[1]!)).toEqual([]);
      expect(userTexts(prompts[1]!)).toEqual(['Read these', unsentNote('leads.xlsx')]);
    });

    it('sends a file the model accepts unchanged, in a single call', async () => {
      const { agent, prompts } = createAgent(rejectsTypes(XLSX));

      const text = await run(agent, mode, turnWith(file('%PDF report', 'report.pdf', 'application/pdf')));

      expect(text).toBe('ok');
      expect(prompts).toHaveLength(1);
      expect(userFileParts(prompts[0]!)).toMatchObject([{ mediaType: 'application/pdf', filename: 'report.pdf' }]);
    });
  });

  it('keeps the images, PDFs, and text files of the request when it replaces the rejected one', async () => {
    const { agent, prompts } = createAgent(rejectsTypes(XLSX));

    await agent.generate(
      turnWith(
        file('PK workbook', 'leads.xlsx', XLSX),
        file('%PDF report', 'report.pdf', 'application/pdf'),
        file(PNG, 'chart.png', 'image/png'),
        file('a,b', 'data.csv', 'text/csv'),
      ),
      { memory: MEMORY },
    );

    expect(userFileParts(prompts.at(-1)!).map(part => part.mediaType)).toEqual([
      'application/pdf',
      'image/png',
      'text/csv',
    ]);
  });

  it('replaces every other file type the model may not read too, since it only tries again once', async () => {
    const { agent, prompts } = createAgent(rejectsTypes(XLSX, 'application/zip'));

    const result = await agent.generate(
      turnWith(file('PK workbook', 'leads.xlsx', XLSX), file('PK archive', undefined, 'application/zip')),
      { memory: MEMORY },
    );

    expect(result.text).toBe('ok');
    expect(prompts).toHaveLength(2);
    expect(userTexts(prompts[1]!)).toEqual(['Read these', unsentNote('leads.xlsx'), unsentNote('application/zip')]);
  });

  it('keeps the rejected file in the stored message', async () => {
    const { agent, recall } = createAgent(rejectsTypes(XLSX));

    await agent.generate(turnWith(file('PK workbook', 'leads.xlsx', XLSX)), { memory: MEMORY });

    const stored = (await recall()).find(message => message.role === 'user');
    expect(stored?.content.parts.map(part => part.type)).toEqual(['text', 'file']);
  });

  it('recovers a thread that already stores a file the model rejects, on every turn', async () => {
    const { agent, prompts, memory } = createAgent(rejectsTypes(XLSX));
    await memory.createThread({ threadId: MEMORY.thread, resourceId: MEMORY.resource });
    await memory.saveMessages({
      messages: [
        {
          id: 'stored-xlsx',
          role: 'user',
          type: 'text',
          threadId: MEMORY.thread,
          resourceId: MEMORY.resource,
          createdAt: new Date(Date.now() - 10_000),
          content: {
            format: 2,
            parts: [
              {
                type: 'file',
                data: `data:${XLSX};base64,${Buffer.from('PK stored').toString('base64')}`,
                mimeType: XLSX,
                filename: 'old.xlsx',
              },
            ],
          },
        },
      ],
    });

    const first = await agent.generate('Hello', { memory: MEMORY });
    const second = await agent.generate('Hello again', { memory: MEMORY });

    expect([first.text, second.text]).toEqual(['ok', 'ok']);
    expect(prompts).toHaveLength(4);
    expect(userTexts(prompts[1]!)).toContain(unsentNote('old.xlsx'));
    expect(userTexts(prompts[3]!)).toContain(unsentNote('old.xlsx'));
  });

  // A provider can reject a file in its HTTP response with no file-specific text, like Gemini's 502.
  describe('when the provider rejects the request over HTTP', () => {
    const httpError = () =>
      new APICallError({
        message: '[Google AI Studio] An internal error has occurred',
        url: 'https://example.com/v1/chat',
        requestBodyValues: {},
        statusCode: 502,
        isRetryable: false,
      });
    const rejectsOverHttp =
      (...mediaTypes: string[]): Rejection =>
      prompt =>
        userFileParts(prompt).some(part => mediaTypes.includes(part.mediaType)) ? httpError() : undefined;

    it('replaces a file the model may not read, and calls the model again', async () => {
      const { agent, prompts } = createAgent(rejectsOverHttp(XLSX));

      const result = await agent.generate(turnWith(file('PK workbook', 'leads.xlsx', XLSX)), { memory: MEMORY });

      expect(result.text).toBe('ok');
      expect(prompts).toHaveLength(2);
      expect(userTexts(prompts[1]!)).toEqual(['Read these', unsentNote('leads.xlsx')]);
    });

    it('keeps the next text-only turn of the thread working', async () => {
      const { agent, prompts } = createAgent(rejectsOverHttp(XLSX));

      await agent.generate(turnWith(file('PK workbook', 'leads.xlsx', XLSX)), { memory: MEMORY });
      const next = await agent.generate('Just say hi', { memory: MEMORY });

      expect(next.text).toBe('ok');
      expect(userTexts(prompts.at(-1)!)).toContain(unsentNote('leads.xlsx'));
    });

    it('leaves the error alone when the request holds no file the model may not read', async () => {
      const { agent, prompts } = createAgent(() => httpError());

      await expect(
        agent.generate(turnWith(file('%PDF report', 'report.pdf', 'application/pdf')), { memory: MEMORY }),
      ).rejects.toThrow('An internal error has occurred');
      expect(prompts).toHaveLength(1);
    });

    // A status that asks to try again later says nothing about the files: the retry processor resends the request as is.
    // Concurrent, since each case waits for the retry processor's delay.
    it.concurrent.for([408, 409, 429, 503, 504])(
      'leaves a %i to the retry processor, which sends the file again',
      async (statusCode, { expect }) => {
        let failed = false;
        const { agent, prompts } = createAgent(() => {
          if (failed) return undefined;
          failed = true;
          return new APICallError({
            message: 'Try again later',
            url: 'https://example.com/v1/chat',
            requestBodyValues: {},
            statusCode,
            isRetryable: true,
          });
        });

        const result = await agent.generate(turnWith(file('PK workbook', 'leads.xlsx', XLSX)), { memory: MEMORY });

        expect(result.text).toBe('ok');
        expect(prompts).toHaveLength(2);
        expect(userFileParts(prompts[1]!)).toHaveLength(1);
        expect(userTexts(prompts[1]!)).toEqual(['Read these']);
      },
    );
  });

  it('leaves a rejection that is not about a file alone', async () => {
    const { agent, prompts } = createAgent(
      () => new UnsupportedFunctionalityError({ functionality: 'tool choice type: required' }),
    );

    await expect(agent.generate(turnWith(file('PK workbook', 'leads.xlsx', XLSX)), { memory: MEMORY })).rejects.toThrow(
      'tool choice type: required',
    );
    expect(prompts).toHaveLength(1);
  });

  it('tries again only once, so a rejection the note does not fix still fails', async () => {
    const { agent, prompts } = createAgent(
      () => new UnsupportedFunctionalityError({ functionality: `file part media type ${XLSX}` }),
    );

    await expect(agent.generate(turnWith(file('PK workbook', 'leads.xlsx', XLSX)), { memory: MEMORY })).rejects.toThrow(
      `file part media type ${XLSX}`,
    );
    expect(prompts).toHaveLength(2);
  });

  it('does nothing for an agent that turns the default error processors off', async () => {
    const { agent, prompts } = createAgent(rejectsTypes(XLSX), { errorProcessorDefaults: false });

    await expect(agent.generate(turnWith(file('PK workbook', 'leads.xlsx', XLSX)), { memory: MEMORY })).rejects.toThrow(
      `file part media type ${XLSX}`,
    );
    expect(prompts).toHaveLength(1);
  });

  describe('when the agent has a sandbox', () => {
    const workbook = 'PK workbook';
    const uploadedNote = (path: string) =>
      [
        '[File uploaded to the sandbox]',
        `path: ${path}`,
        'name: leads.xlsx',
        `type: ${XLSX}`,
        `size: ${workbook.length} bytes`,
      ].join('\n');
    const workbookPath = `uploads/${MEMORY.thread}/${createHash('sha256').update(workbook).digest('hex')}.xlsx`;

    it('uploads the rejected file to the sandbox and gives the model its path instead', async () => {
      const { sandbox, writes } = createFakeSandbox();
      const { agent, prompts, recall } = createAgent(rejectsTypes(XLSX), { sandbox });

      const result = await agent.generate(turnWith(file(workbook, 'leads.xlsx', XLSX)), { memory: MEMORY });

      expect(result.text).toBe('ok');
      expect(writes.flat().map(written => written.content.toString())).toEqual([workbook]);
      expect(userTexts(prompts[1]!)).toEqual(['Read these', uploadedNote(workbookPath)]);
      const stored = (await recall()).find(message => message.role === 'user');
      expect(stored?.content.parts.map(part => part.type)).toEqual(['text', 'file']);
    });

    it('uploads the rejected file on a durable agent too', async () => {
      const { sandbox, writes } = createFakeSandbox();
      const { agent, prompts } = createAgent(rejectsTypes(XLSX), { sandbox });
      void new Mastra({ agents: { 'unsupported-file-agent': agent }, storage: new InMemoryStore() });
      const pubsub = new EventEmitterPubSub();

      try {
        const result = await createDurableAgent({ agent, pubsub }).stream(
          turnWith(file(workbook, 'leads.xlsx', XLSX)),
          {
            memory: MEMORY,
            maxSteps: 1,
          },
        );
        for await (const _chunk of result.fullStream) {
          // drain
        }
      } finally {
        await pubsub.close();
      }

      expect(writes.flat().map(written => written.content.toString())).toEqual([workbook]);
      expect(userTexts(prompts.at(-1)!)).toEqual(['Read these', uploadedNote(workbookPath)]);
    });

    it('falls back to a note when the workspace resolves no sandbox', async () => {
      const { agent, prompts } = createAgent(rejectsTypes(XLSX), {
        sandbox: (() => undefined) as unknown as WorkspaceSandboxResolver,
      });

      const result = await agent.generate(turnWith(file(workbook, 'leads.xlsx', XLSX)), { memory: MEMORY });

      expect(result.text).toBe('ok');
      expect(userTexts(prompts[1]!)).toEqual(['Read these', unsentNote('leads.xlsx')]);
    });

    it('falls back to a note when the upload fails, without stopping the turn', async () => {
      const { sandbox } = createFakeSandbox({
        writeFiles: async () => {
          throw new Error('disk full');
        },
      });
      const { agent, prompts } = createAgent(rejectsTypes(XLSX), { sandbox });

      const result = await agent.generate(turnWith(file(workbook, 'leads.xlsx', XLSX)), { memory: MEMORY });

      expect(result.text).toBe('ok');
      expect(result.tripwire).toBeUndefined();
      expect(userTexts(prompts[1]!)).toEqual(['Read these', unsentNote('leads.xlsx')]);
    });
  });
});

describe('UnsupportedFileHandler, for a file or image in a tool result the provider rejects', () => {
  // 1x1 lossless WebP, as a screenshot saved under a `.png` name.
  const WEBP = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');
  // A rate-limit page saved as `.pdf`.
  const HTML = Buffer.from(
    '<!DOCTYPE html><html><title>429 Too Many Requests</title><h1>429 Too Many Requests</h1></html>',
  );
  // Both start with a PDF header. The provider can't parse the first one; the second one is fine.
  const CORRUPT_PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R\n\x00\x00 truncated');
  const PDF = Buffer.from(
    '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n',
  );
  const NOTE = (mediaType: string) =>
    `[file omitted (${mediaType}): the provider rejected it as invalid; read it as text or check its type]`;

  /** A file the `view` tool returns; `items`, when given, are the result's content items after the path instead. */
  type ViewedFile = { path: string; bytes: Buffer; mediaType: string; items?: ToolItem[] };
  type ToolItem = { type: string; text?: string; data?: string; mediaType?: string; url?: string };

  const toolItems = (prompt: LanguageModelV2Prompt): ToolItem[] =>
    prompt
      .flatMap(message => (message.role === 'tool' ? message.content : []))
      .flatMap(part => (part.output.type === 'content' ? (part.output.value as ToolItem[]) : []));
  const toolMedia = (prompt: LanguageModelV2Prompt) => toolItems(prompt).filter(item => item.type === 'media');
  const toolTexts = (prompt: LanguageModelV2Prompt) => toolItems(prompt).flatMap(item => item.text ?? []);
  const holds = (prompt: LanguageModelV2Prompt, bytes: Buffer, mediaType: string) =>
    toolMedia(prompt).some(item => item.mediaType === mediaType && item.data === bytes.toString('base64'));

  // The two provider 400s for an invalid file part, as the AI SDK surfaces them.
  const anthropicMismatch = () =>
    new APICallError({
      message:
        'messages.2.content.0.tool_result.content.1.image.source.base64: The image was specified using the image/png media type, but the image appears to be a image/webp image',
      url: 'https://api.anthropic.com/v1/messages',
      requestBodyValues: {},
      statusCode: 400,
      responseBody:
        '{"type":"error","error":{"type":"invalid_request_error","message":"messages.2.content.0.tool_result.content.1.image.source.base64: The image was specified using the image/png media type, but the image appears to be a image/webp image"}}',
      isRetryable: false,
    });
  const openAIInvalidFile = () =>
    new APICallError({
      message: 'The file you uploaded is badly formatted or corrupted. Please fix the file and try again.',
      url: 'https://api.openai.com/v1/responses',
      requestBodyValues: {},
      statusCode: 400,
      responseBody:
        '{"error":{"message":"The file you uploaded is badly formatted or corrupted. Please fix the file and try again.","type":"invalid_request_error","param":"input","code":"invalid_file"}}',
      isRetryable: false,
    });

  /**
   * The error the provider's own AI SDK package throws when the API answers 400 with `body` to `prompt`. Unlike the
   * errors above, it carries the request as the provider received it, which the error's path points into.
   */
  async function providerError(provider: 'anthropic' | 'openai', prompt: LanguageModelV2Prompt, body: unknown) {
    const fetch = async () =>
      new Response(JSON.stringify(body), { status: 400, headers: { 'content-type': 'application/json' } });
    const model =
      provider === 'anthropic'
        ? createAnthropic({ apiKey: 'test-key', fetch })('claude-sonnet-4-5')
        : createOpenAI({ apiKey: 'test-key', fetch }).responses('gpt-5');
    return model.doGenerate({ prompt }).then(
      () => new Error('the provider accepted the request'),
      (error: Error) => error,
    );
  }
  const OPENAI_INVALID_FILE = {
    error: {
      message: 'The file you uploaded is badly formatted or corrupted. Please fix the file and try again.',
      type: 'invalid_request_error',
      param: 'input',
      code: 'invalid_file',
    },
  };
  const anthropicMismatchAt = (path: string) => ({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: `${path}: The image was specified using the image/png media type, but the image appears to be a image/webp image`,
    },
  });

  /** The tool results' content as stored in memory, which later turns are built from. */
  const storedModelOutputs = async (recall: ReturnType<typeof createViewAgent>['recall']) =>
    (await recall())
      .flatMap(message => message.content.parts)
      .flatMap(part =>
        part.type === 'tool-invocation'
          ? [(part.providerMetadata?.mastra as { modelOutput?: { value: ToolItem[] } }).modelOutput]
          : [],
      );
  const viewOutput = ({ path, bytes, mediaType }: ViewedFile) => ({
    type: 'content',
    value: [
      { type: 'text', text: path },
      { type: 'media', data: bytes.toString('base64'), mediaType },
    ],
  });

  /** An agent whose model views `files` with a `view` tool on its first call, then answers `ok`. */
  function createViewAgent(
    files: ViewedFile[],
    reject: (prompt: LanguageModelV2Prompt) => Error | undefined | Promise<Error | undefined>,
  ) {
    const prompts: LanguageModelV2Prompt[] = [];
    // First call: view every file. Once the results are in: reject them, or answer `ok`.
    const respond = async (prompt: LanguageModelV2Prompt) => {
      prompts.push(prompt);
      const viewed = prompt.some(message => message.role === 'tool');
      const error = viewed ? await reject(prompt) : undefined;
      if (error) throw error;
      return viewed
        ? { content: [{ type: 'text' as const, text: 'ok' }], finishReason: 'stop' as const }
        : {
            content: files.map((viewedFile, index) => ({
              type: 'tool-call' as const,
              toolCallId: `call-${index}`,
              toolName: 'view',
              input: JSON.stringify({ path: viewedFile.path }),
            })),
            finishReason: 'tool-calls' as const,
          };
    };
    const model = new MockLanguageModelV2({
      doGenerate: async ({ prompt }) => ({ ...(await respond(prompt)), usage, warnings: [] }),
      doStream: async ({ prompt }) => {
        const { content, finishReason } = await respond(prompt);
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start' as const, warnings: [] },
            ...content.flatMap(part =>
              part.type === 'text'
                ? [
                    { type: 'text-start' as const, id: 'text-1' },
                    { type: 'text-delta' as const, id: 'text-1', delta: part.text },
                    { type: 'text-end' as const, id: 'text-1' },
                  ]
                : [part],
            ),
            { type: 'finish' as const, finishReason, usage },
          ]),
        };
      },
    });
    const view = createTool({
      id: 'view',
      description: 'View a file',
      inputSchema: z.object({ path: z.string() }),
      execute: async ({ path }) => {
        const viewedFile = files.find(candidate => candidate.path === path)!;
        return {
          path,
          data: viewedFile.bytes.toString('base64'),
          mediaType: viewedFile.mediaType,
          items: viewedFile.items,
        };
      },
      // Like the workspace `view` tool: a header and the file as a media part.
      toModelOutput: (result: { path: string; data: string; mediaType: string; items?: ToolItem[] }) => ({
        type: 'content',
        value: [
          { type: 'text', text: result.path },
          ...(result.items ?? [{ type: 'media', data: result.data, mediaType: result.mediaType }]),
        ],
      }),
    });
    const memory = new MockMemory();
    const agent = new Agent({
      id: 'view-agent',
      name: 'view-agent',
      instructions: 'Answer briefly.',
      model,
      memory,
      tools: { view },
    });
    const recall = async () => (await memory.recall({ threadId: MEMORY.thread, resourceId: MEMORY.resource })).messages;
    return { agent, prompts, recall };
  }

  describe.each([
    {
      shape: "Anthropic's media type mismatch",
      viewed: { path: 'screenshot.png', bytes: WEBP, mediaType: 'image/png' },
      reject: (prompt: LanguageModelV2Prompt) => (holds(prompt, WEBP, 'image/png') ? anthropicMismatch() : undefined),
    },
    {
      shape: "OpenAI's invalid_file",
      viewed: { path: 'report.pdf', bytes: HTML, mediaType: 'application/pdf' },
      reject: (prompt: LanguageModelV2Prompt) =>
        holds(prompt, HTML, 'application/pdf') ? openAIInvalidFile() : undefined,
    },
  ])('on $shape', ({ viewed, reject }) => {
    it.each(['generate', 'stream'] as const)(
      'replaces the part with a note in the history and calls the model again (%s)',
      async mode => {
        const { agent, prompts, recall } = createViewAgent([viewed], reject);

        const text = await run(agent, mode, 'Look at the file');

        expect(text).toBe('ok');
        expect(prompts).toHaveLength(3);
        expect(holds(prompts[1]!, viewed.bytes, viewed.mediaType)).toBe(true);
        expect(toolMedia(prompts[2]!)).toEqual([]);
        expect(toolTexts(prompts[2]!)).toEqual([viewed.path, NOTE(viewed.mediaType)]);

        expect(await storedModelOutputs(recall)).toEqual([
          {
            type: 'content',
            value: [
              { type: 'text', text: viewed.path },
              { type: 'text', text: NOTE(viewed.mediaType) },
            ],
          },
        ]);
      },
    );
  });

  it('keeps the images whose bytes match their type', async () => {
    const { agent, prompts } = createViewAgent(
      [
        { path: 'diagram.png', bytes: PNG, mediaType: 'image/png' },
        { path: 'screenshot.png', bytes: WEBP, mediaType: 'image/png' },
      ],
      // Anthropic's path to the second tool result's image.
      prompt =>
        holds(prompt, WEBP, 'image/png')
          ? providerError(
              'anthropic',
              prompt,
              anthropicMismatchAt('messages.2.content.1.tool_result.content.1.image.source.base64'),
            )
          : undefined,
    );

    const result = await agent.generate('Look at the files', { memory: MEMORY });

    expect(result.text).toBe('ok');
    expect(prompts).toHaveLength(3);
    expect(toolMedia(prompts[2]!)).toEqual([{ type: 'media', data: PNG.toString('base64'), mediaType: 'image/png' }]);
    expect(toolTexts(prompts[2]!)).toEqual(['diagram.png', 'screenshot.png', NOTE('image/png')]);
  });

  it('replaces a file whose type matches when it is the only file in the request', async () => {
    const viewed = { path: 'scan.pdf', bytes: CORRUPT_PDF, mediaType: 'application/pdf' };
    const { agent, prompts, recall } = createViewAgent([viewed], prompt =>
      holds(prompt, CORRUPT_PDF, 'application/pdf') ? providerError('openai', prompt, OPENAI_INVALID_FILE) : undefined,
    );

    const result = await agent.generate('Look at the file', { memory: MEMORY });

    expect(result.text).toBe('ok');
    expect(prompts).toHaveLength(3);
    expect(toolTexts(prompts[2]!)).toEqual(['scan.pdf', NOTE('application/pdf')]);
    expect(await storedModelOutputs(recall)).toEqual([
      {
        type: 'content',
        value: [
          { type: 'text', text: 'scan.pdf' },
          { type: 'text', text: NOTE('application/pdf') },
        ],
      },
    ]);
  });

  it.each(['generate', 'stream'] as const)(
    'leaves the history alone when the error does not say which of two valid-looking files it means (%s)',
    async mode => {
      const files = [
        { path: 'scan.pdf', bytes: CORRUPT_PDF, mediaType: 'application/pdf' },
        { path: 'report.pdf', bytes: PDF, mediaType: 'application/pdf' },
      ];
      const { agent, prompts, recall } = createViewAgent(files, prompt =>
        holds(prompt, CORRUPT_PDF, 'application/pdf')
          ? providerError('openai', prompt, OPENAI_INVALID_FILE)
          : undefined,
      );

      await expect(run(agent, mode, 'Look at the files')).rejects.toThrow('badly formatted or corrupted');

      // No retry: replacing either file would be a guess, and a wrong guess would stay in the history.
      expect(prompts).toHaveLength(2);
      expect(await storedModelOutputs(recall)).toEqual(files.map(viewOutput));
    },
  );

  it('tries again only once, so a rejection the note does not fix still fails', async () => {
    const { agent, prompts } = createViewAgent([{ path: 'screenshot.png', bytes: WEBP, mediaType: 'image/png' }], () =>
      anthropicMismatch(),
    );

    await expect(agent.generate('Look at the file', { memory: MEMORY })).rejects.toThrow('appears to be a image/webp');
    expect(prompts).toHaveLength(3);
    expect(toolTexts(prompts[2]!)).toContain(NOTE('image/png'));
  });

  it('leaves a matching tool image alone when an unreadable user file may be the rejected part', async () => {
    const workbook = file('PK workbook', 'leads.xlsx', XLSX);
    const { agent, prompts } = createViewAgent([{ path: 'diagram.png', bytes: PNG, mediaType: 'image/png' }], prompt =>
      userFileParts(prompt).some(part => part.mediaType === XLSX) ? openAIInvalidFile() : undefined,
    );

    const result = await agent.generate(turnWith(workbook), { memory: MEMORY });

    expect(result.text).toBe('ok');
    expect(prompts).toHaveLength(3);
    expect(holds(prompts[2]!, PNG, 'image/png')).toBe(true);
    expect(userTexts(prompts[2]!)).toEqual(['Read these', unsentNote('leads.xlsx')]);
  });

  it.each(['generate', 'stream'] as const)(
    'preserves a bad tool file when an ambiguous rejection may be for an unreadable user file (%s)',
    async mode => {
      const workbook = file('PK workbook', 'leads.xlsx', XLSX);
      const viewed = { path: 'report.pdf', bytes: HTML, mediaType: 'application/pdf' };
      const { agent, prompts, recall } = createViewAgent([viewed], prompt =>
        userFileParts(prompt).some(part => part.mediaType === XLSX) ? openAIInvalidFile() : undefined,
      );

      expect(await run(agent, mode, turnWith(workbook))).toBe('ok');
      expect(prompts).toHaveLength(3);
      expect(userTexts(prompts[2]!)).toEqual(['Read these', unsentNote('leads.xlsx')]);
      expect(holds(prompts[2]!, HTML, 'application/pdf')).toBe(true);
      expect(await storedModelOutputs(recall)).toEqual([viewOutput(viewed)]);
    },
  );

  it('omits a specifically rejected tool image even when an unreadable user file is present', async () => {
    const workbook = file('PK workbook', 'leads.xlsx', XLSX);
    const viewed = { path: 'screenshot.png', bytes: WEBP, mediaType: 'image/png' };
    const { agent, prompts, recall } = createViewAgent([viewed], prompt =>
      holds(prompt, WEBP, 'image/png')
        ? new APICallError({
            message: anthropicMismatchAt('messages.2.content.0.tool_result.content.1.image.source.base64').error
              .message,
            url: 'https://api.anthropic.com/v1/messages',
            requestBodyValues: {
              messages: [
                {},
                {},
                {
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: 'call-0',
                      content: [
                        { type: 'text', text: viewed.path },
                        { type: 'image', source: { data: WEBP.toString('base64') } },
                      ],
                    },
                  ],
                },
              ],
            },
            statusCode: 400,
            isRetryable: false,
          })
        : undefined,
    );

    expect((await agent.generate(turnWith(workbook), { memory: MEMORY })).text).toBe('ok');
    expect(prompts).toHaveLength(3);
    expect(toolTexts(prompts[2]!)).toEqual([viewed.path, NOTE('image/png')]);
    expect(userFileParts(prompts[2]!)).toEqual(userFileParts(prompts[1]!));
    expect(await storedModelOutputs(recall)).toEqual([
      {
        type: 'content',
        value: [
          { type: 'text', text: viewed.path },
          { type: 'text', text: NOTE('image/png') },
        ],
      },
    ]);
  });

  it('keeps a mismatched image in another tool result when the error names one result', async () => {
    const named = { path: 'screenshot.png', bytes: WEBP, mediaType: 'image/png' };
    const other = { path: 'page.png', bytes: HTML, mediaType: 'image/png' };
    const { agent, prompts, recall } = createViewAgent([named, other], prompt =>
      holds(prompt, WEBP, 'image/png')
        ? providerError(
            'anthropic',
            prompt,
            anthropicMismatchAt('messages.2.content.0.tool_result.content.1.image.source.base64'),
          )
        : undefined,
    );

    expect((await agent.generate('Look at the files', { memory: MEMORY })).text).toBe('ok');
    expect(prompts).toHaveLength(3);
    expect(toolTexts(prompts[2]!)).toEqual([named.path, NOTE('image/png'), other.path]);
    expect(toolMedia(prompts[2]!)).toEqual([{ type: 'media', data: HTML.toString('base64'), mediaType: 'image/png' }]);
    expect(await storedModelOutputs(recall)).toEqual([
      {
        type: 'content',
        value: [
          { type: 'text', text: named.path },
          { type: 'text', text: NOTE('image/png') },
        ],
      },
      viewOutput(other),
    ]);
  });

  it('keeps the same bytes in another tool result when the error path names one result', async () => {
    const named = { path: 'before.png', bytes: PNG, mediaType: 'image/png' };
    const other = { path: 'after.png', bytes: PNG, mediaType: 'image/png' };
    let rejections = 0;
    const { agent, prompts, recall } = createViewAgent([named, other], prompt =>
      rejections++ === 0
        ? providerError(
            'anthropic',
            prompt,
            anthropicMismatchAt('messages.2.content.0.tool_result.content.1.image.source.base64'),
          )
        : undefined,
    );

    expect((await agent.generate('Look at the files', { memory: MEMORY })).text).toBe('ok');
    expect(prompts).toHaveLength(3);
    expect(toolTexts(prompts[2]!)).toEqual([named.path, NOTE('image/png'), other.path]);
    expect(toolMedia(prompts[2]!)).toEqual([{ type: 'media', data: PNG.toString('base64'), mediaType: 'image/png' }]);
    expect(await storedModelOutputs(recall)).toEqual([
      {
        type: 'content',
        value: [
          { type: 'text', text: named.path },
          { type: 'text', text: NOTE('image/png') },
        ],
      },
      viewOutput(other),
    ]);
  });

  it('keeps a valid same-byte sibling in the tool result when the error path names one item', async () => {
    // One result holds the same WebP bytes twice: labelled image/png (rejected), and correctly as image/webp.
    const viewed = {
      path: 'screens',
      bytes: WEBP,
      mediaType: 'image/png',
      items: [
        { type: 'media', data: WEBP.toString('base64'), mediaType: 'image/png' },
        { type: 'media', data: WEBP.toString('base64'), mediaType: 'image/webp' },
      ],
    };
    let rejections = 0;
    const { agent, prompts, recall } = createViewAgent([viewed], prompt =>
      rejections++ === 0
        ? providerError(
            'anthropic',
            prompt,
            anthropicMismatchAt('messages.2.content.0.tool_result.content.1.image.source.base64'),
          )
        : undefined,
    );

    expect((await agent.generate('Look at the files', { memory: MEMORY })).text).toBe('ok');
    expect(prompts).toHaveLength(3);
    expect(toolMedia(prompts[1]!)).toHaveLength(2);
    expect(toolTexts(prompts[2]!)).toEqual([viewed.path, NOTE('image/png')]);
    expect(toolMedia(prompts[2]!)).toEqual([{ type: 'media', data: WEBP.toString('base64'), mediaType: 'image/webp' }]);
    expect(await storedModelOutputs(recall)).toEqual([
      {
        type: 'content',
        value: [
          { type: 'text', text: viewed.path },
          { type: 'text', text: NOTE('image/png') },
          { type: 'media', data: WEBP.toString('base64'), mediaType: 'image/webp' },
        ],
      },
    ]);
  });

  const CHART_URL = 'https://example.com/chart.png';
  // AI SDK v7 provider packages send `new URL(url).toString()`, so this one reaches Anthropic respelled.
  const RAW_URL = 'HTTPS://Example.COM/charts/Q3 chart.png';
  const URL_FORMS = [
    { urlLabel: 'an image-url item', urlItem: { type: 'image-url', url: CHART_URL }, sentUrl: CHART_URL },
    // The legacy stored form: a `media` item whose data is the URL.
    {
      urlLabel: 'a legacy media URL',
      urlItem: { type: 'media', data: CHART_URL, mediaType: 'image/png' },
      sentUrl: CHART_URL,
    },
    {
      urlLabel: 'an image-url item v7 normalizes',
      urlItem: { type: 'image-url', url: RAW_URL },
      sentUrl: new URL(RAW_URL).toString(),
    },
    {
      urlLabel: 'a legacy media URL v7 normalizes',
      urlItem: { type: 'media', data: RAW_URL, mediaType: 'image/png' },
      sentUrl: new URL(RAW_URL).toString(),
    },
  ];
  const SIBLINGS = [
    { siblingLabel: 'the same bytes', siblingBytes: WEBP, siblingType: 'image/webp' },
    { siblingLabel: 'different bytes', siblingBytes: PNG, siblingType: 'image/png' },
  ];
  it.each(URL_FORMS.flatMap(form => SIBLINGS.map(sibling => ({ ...form, ...sibling }))))(
    'maps an exact path past $urlLabel to the rejected item, keeping the URL and a sibling with $siblingLabel',
    async ({ urlItem, sentUrl, siblingBytes, siblingType }) => {
      const rejected = { type: 'media', data: WEBP.toString('base64'), mediaType: 'image/png' };
      const sibling = { type: 'media', data: siblingBytes.toString('base64'), mediaType: siblingType };
      const viewed = {
        path: 'screens',
        bytes: WEBP,
        mediaType: 'image/png',
        items: [urlItem, rejected, sibling],
      };
      // The request as the AI SDK v6 and v7 Anthropic packages send it: the URL is a media block too, before the
      // rejected one.
      const toolResult = {
        type: 'tool_result',
        tool_use_id: 'call-0',
        content: [
          { type: 'text', text: viewed.path },
          { type: 'image', source: { type: 'url', url: sentUrl } },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: rejected.data } },
          { type: 'image', source: { type: 'base64', media_type: siblingType, data: sibling.data } },
        ],
      };
      const path = 'messages.2.content.0.tool_result.content.2.image.source.base64';
      let rejections = 0;
      const { agent, prompts, recall } = createViewAgent([viewed], () =>
        rejections++ === 0
          ? new APICallError({
              message: anthropicMismatchAt(path).error.message,
              url: 'https://api.anthropic.com/v1/messages',
              requestBodyValues: { messages: [{}, {}, { role: 'user', content: [toolResult] }] },
              statusCode: 400,
              responseBody: JSON.stringify(anthropicMismatchAt(path)),
              isRetryable: false,
            })
          : undefined,
      );

      expect((await agent.generate('Look at the files', { memory: MEMORY })).text).toBe('ok');
      expect(prompts).toHaveLength(3);
      // The retry and the stored history keep the URL and the sibling; only the rejected item becomes a note.
      const kept = [{ type: 'text', text: viewed.path }, urlItem, { type: 'text', text: NOTE('image/png') }, sibling];
      expect(toolItems(prompts[2]!)).toEqual(kept);
      expect(await storedModelOutputs(recall)).toEqual([{ type: 'content', value: kept }]);
    },
  );

  it('leaves a tool file alone when a user file in the request has the same bytes', async () => {
    const notes = file(CORRUPT_PDF, 'notes.txt', 'text/plain');
    const viewed = { path: 'scan.pdf', bytes: CORRUPT_PDF, mediaType: 'application/pdf' };
    const base64 = CORRUPT_PDF.toString('base64');
    const { agent, prompts, recall } = createViewAgent([viewed], prompt =>
      holds(prompt, CORRUPT_PDF, 'application/pdf')
        ? new APICallError({
            message: OPENAI_INVALID_FILE.error.message,
            url: 'https://api.openai.com/v1/responses',
            requestBodyValues: {
              input: [
                {
                  role: 'user',
                  content: [
                    { type: 'input_file', filename: 'notes.txt', file_data: `data:text/plain;base64,${base64}` },
                  ],
                },
                {
                  type: 'function_call_output',
                  call_id: 'call-0',
                  output: [
                    { type: 'input_file', filename: 'scan.pdf', file_data: `data:application/pdf;base64,${base64}` },
                  ],
                },
              ],
            },
            statusCode: 400,
            responseBody: JSON.stringify(OPENAI_INVALID_FILE),
            isRetryable: false,
          })
        : undefined,
    );

    // Two files share the bytes, so the error doesn't say which one it means: no tool history is changed.
    await expect(agent.generate(turnWith(notes), { memory: MEMORY })).rejects.toThrow('badly formatted or corrupted');
    expect(prompts).toHaveLength(2);
    expect(await storedModelOutputs(recall)).toEqual([viewOutput(viewed)]);
  });

  it('parses a long malformed provider path without delaying recovery', async () => {
    const viewed = { path: 'screenshot.png', bytes: WEBP, mediaType: 'image/png' };
    const path = `A${'.A.0'.repeat(12000)}`;
    const { agent, prompts } = createViewAgent(
      [viewed],
      () =>
        new APICallError({
          message: `${path} The image was specified using the image/png media type, but the image appears to be a image/webp image`,
          url: 'https://api.anthropic.com/v1/messages',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        }),
    );

    await expect(agent.generate('Look at the file', { memory: MEMORY })).rejects.toThrow('appears to be a image/webp');
    expect(prompts).toHaveLength(3);
    expect(toolTexts(prompts[2]!)).toContain(NOTE('image/png'));
  });

  it('leaves the history alone on a 400 that is not about a file part', async () => {
    const { agent, prompts } = createViewAgent(
      [{ path: 'screenshot.png', bytes: WEBP, mediaType: 'image/png' }],
      () =>
        new APICallError({
          message: 'messages: text content blocks must be non-empty',
          url: 'https://api.anthropic.com/v1/messages',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        }),
    );

    await expect(agent.generate('Look at the file', { memory: MEMORY })).rejects.toThrow('must be non-empty');
    expect(prompts).toHaveLength(2);
    expect(holds(prompts[1]!, WEBP, 'image/png')).toBe(true);
  });
});
