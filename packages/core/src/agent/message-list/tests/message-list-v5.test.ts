import type { CoreMessage as AIV4CoreMessage, UIMessage as AIV4UIMessage } from '@internal/ai-sdk-v4';
import { isToolUIPart } from '@internal/ai-sdk-v5';
import type { ModelMessage as AIV5ModelMessage, UIMessage as AIV5UIMessage } from '@internal/ai-sdk-v5';
import { describe, expect, it } from 'vitest';
import { AIV5Adapter } from '../adapters';
import { TypeDetector } from '../detection/TypeDetector';
import type { MastraDBMessage } from '../index';
import { MessageList } from '../index';

// Use TypeDetector's static methods for V4/V5 detection
const hasAIV5CoreMessageCharacteristics = TypeDetector.hasAIV5CoreMessageCharacteristics;
const hasAIV5UIMessageCharacteristics = TypeDetector.hasAIV5UIMessageCharacteristics;

const threadId = 'test-thread';
const resourceId = 'test-resource';

describe('MessageList V5 Support', () => {
  describe('V4/V5 Detection', () => {
    describe('hasAIV5CoreMessageCharacteristics', () => {
      it('ignores malformed entries before valid v5 content', () => {
        const message = {
          role: 'assistant',
          content: [undefined, { type: 'text', text: 'hello' }],
        } as never;

        expect(() => hasAIV5CoreMessageCharacteristics(message)).not.toThrow();
        expect(hasAIV5CoreMessageCharacteristics(message)).toBe(true);
      });

      it('detects v6 approval content after a malformed entry', () => {
        const message = {
          role: 'assistant',
          content: [
            undefined,
            {
              type: 'tool-approval-request',
              approvalId: 'approval-1',
              toolCallId: 'call-1',
            },
          ],
        } as never;

        expect(() => TypeDetector.hasAIV6CoreMessageCharacteristics(message)).not.toThrow();
        expect(TypeDetector.hasAIV6CoreMessageCharacteristics(message)).toBe(true);
      });

      it('classifies missing content without throwing', () => {
        const message = { role: 'assistant', content: undefined } as never;

        expect(() => TypeDetector.hasAIV6CoreMessageCharacteristics(message)).not.toThrow();
        expect(() => hasAIV5CoreMessageCharacteristics(message)).not.toThrow();
        expect(TypeDetector.hasAIV6CoreMessageCharacteristics(message)).toBe(false);
        expect(hasAIV5CoreMessageCharacteristics(message)).toBe(true);
      });

      it('should detect v5 messages with output in tool-result parts', () => {
        const v5Message: AIV5ModelMessage = {
          role: 'assistant',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'example',
              output: { type: 'text', value: 'success' }, // v5 uses output
            },
          ],
        };

        expect(hasAIV5CoreMessageCharacteristics(v5Message)).toBe(true);
      });

      it('should detect v4 messages with result in tool-result parts', () => {
        const v4Message: AIV4CoreMessage = {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolName: 'test',
              toolCallId: 'call-1',
              result: { data: 'success' }, // v4 uses result
            },
          ],
        };

        expect(hasAIV5CoreMessageCharacteristics(v4Message)).toBe(false);
      });

      it('should detect v5 messages with input in tool-call parts', () => {
        const v5Message: AIV5ModelMessage = {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              input: { param: 'value' }, // v5 uses input
              toolName: 'test-tool',
            },
          ],
        };

        expect(hasAIV5CoreMessageCharacteristics(v5Message)).toBe(true);
      });

      it('should detect v4 messages with args in tool-call parts', () => {
        const v4Message: AIV4CoreMessage = {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              args: { param: 'value' }, // v4 uses args
              toolName: 'test-tool',
            },
          ],
        };

        expect(hasAIV5CoreMessageCharacteristics(v4Message)).toBe(false);
      });

      it('should detect v5 messages with mediaType in file parts', () => {
        const v5Message: AIV5ModelMessage = {
          role: 'user',
          content: [
            {
              type: 'file',
              data: 'base64data',
              mediaType: 'image/png', // v5 uses mediaType
            },
          ],
        };

        expect(hasAIV5CoreMessageCharacteristics(v5Message)).toBe(true);
      });

      it('should detect v4 messages with mimeType in file parts', () => {
        const v4Message: AIV4CoreMessage = {
          role: 'user',
          content: [
            {
              type: 'file',
              data: 'base64data',
              mimeType: 'image/png', // v4 uses mimeType
            },
          ],
        };

        expect(hasAIV5CoreMessageCharacteristics(v4Message)).toBe(false);
      });

      it('should detect v4 messages with experimental_providerMetadata', () => {
        const v4Message: AIV4CoreMessage = {
          role: 'assistant',
          content: 'Hello',
          experimental_providerMetadata: { custom: { stuff: 'data' } }, // v4-only property
        };

        expect(hasAIV5CoreMessageCharacteristics(v4Message)).toBe(false);
      });

      it('should detect v4 messages with redacted-reasoning type', () => {
        const v4Message: AIV4CoreMessage = {
          role: 'assistant',
          content: [
            {
              type: 'redacted-reasoning', // v4-only type
              data: 'redacted',
            },
          ],
        };

        expect(hasAIV5CoreMessageCharacteristics(v4Message)).toBe(false);
      });

      it('should treat identical messages as v5-compatible', () => {
        const identicalMessage: AIV4CoreMessage | AIV5ModelMessage = {
          role: 'user',
          content: 'Hello world', // string content is identical in both
        };

        // Should return true because the format is identical
        expect(hasAIV5CoreMessageCharacteristics(identicalMessage)).toBe(true);
      });

      it('should treat messages with no distinguishing features as v5-compatible', () => {
        const simpleMessage: AIV4CoreMessage | AIV5ModelMessage = {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: 'Simple text message',
            },
          ],
        };

        // Should return true because no v4-specific features found
        expect(hasAIV5CoreMessageCharacteristics(simpleMessage)).toBe(true);
      });
    });

    describe('hasAIV5UIMessageCharacteristics', () => {
      it('should detect v4 messages with toolInvocations array', () => {
        const v4Message = {
          id: 'msg-1',
          role: 'assistant',
          content: 'Processing...',
          parts: [],
          toolInvocations: [
            {
              toolCallId: 'call-1',
              toolName: 'test-tool',
              args: { param: 'value' },
              state: 'result',
              result: { data: 'success' },
            },
          ],
        } satisfies AIV4UIMessage;

        expect(hasAIV5UIMessageCharacteristics(v4Message)).toBe(false);
      });

      it('should detect v5 messages with tool parts having tool-${toolName} format', () => {
        const v5Message: AIV5UIMessage = {
          id: 'msg-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-test-tool', // v5 format
              toolCallId: 'call-1',
              input: { param: 'value' },
              state: 'output-available',
              output: { data: 'success' },
            },
          ],
        };

        expect(hasAIV5UIMessageCharacteristics(v5Message)).toBe(true);
      });

      it('should detect v4 messages with tool-invocation type', () => {
        const v4Message: AIV4UIMessage = {
          id: 'msg-1',
          role: 'assistant',
          content: '',
          parts: [
            {
              type: 'text',
              text: 'Calling tool...',
            },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-1',
                toolName: 'test-tool',
                args: { param: 'value' },
                state: 'result',
                result: { data: 'success' },
              },
            },
          ],
        };

        expect(hasAIV5UIMessageCharacteristics(v4Message)).toBe(false);
      });

      it('should detect v5 messages with source-url type', () => {
        const v5Message: AIV5UIMessage = {
          id: 'msg-1',
          role: 'user',
          parts: [
            {
              type: 'source-url', // v5 type
              sourceId: '1',
              url: 'https://example.com',
            },
          ],
        };

        expect(hasAIV5UIMessageCharacteristics(v5Message)).toBe(true);
      });

      it('should detect v4 messages with source type', () => {
        const v4Message: AIV4UIMessage = {
          id: 'msg-1',
          role: 'user',
          content: '',
          parts: [
            {
              type: 'source', // v4 type
              source: {
                url: 'https://example.com',
                sourceType: 'url',
                id: '1',
                providerMetadata: { custom: { stuff: 'ok' } },
              },
            },
          ],
        };

        expect(hasAIV5UIMessageCharacteristics(v4Message)).toBe(false);
      });
    });
  });

  describe('Message Conversion', () => {
    describe('V3 to V5 UI Message conversion', () => {
      it('should convert text parts correctly', () => {
        const list = new MessageList({ threadId, resourceId });
        list.add('Hello from user', 'input');

        const v5Messages = list.get.all.aiV5.ui();
        expect(v5Messages).toHaveLength(1);
        expect(v5Messages[0].role).toBe('user');

        // Find the text part (there may be additional parts like step-start)
        const textPart = v5Messages[0].parts.find(p => p.type === 'text');
        expect(textPart).toMatchObject({
          type: 'text',
          text: 'Hello from user',
        });
      });

      it('should convert tool invocations with pending state', () => {
        const list = new MessageList({ threadId, resourceId });
        const v2Message: MastraDBMessage = {
          id: 'msg-1',
          role: 'assistant',
          createdAt: new Date(),
          threadId,
          resourceId,
          content: {
            format: 2,
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: {
                  toolCallId: 'call-1',
                  toolName: 'test-tool',
                  step: 1,
                  state: 'call',
                  args: { param: 'value' },
                },
              },
            ],
          },
        };

        list.add(v2Message, 'response');
        const v5Messages = list.get.all.aiV5.ui();

        // Find the tool part
        const toolPart = v5Messages[0].parts.find(
          p => p.type && typeof p.type === 'string' && p.type.startsWith('tool-'),
        );

        expect(toolPart).toMatchObject({
          type: 'tool-test-tool',
          toolCallId: 'call-1',
          input: { param: 'value' },
          state: 'input-available', // Correct v5 state
        });
      });

      it('should convert tool invocations with result state', () => {
        const list = new MessageList({ threadId, resourceId });
        const v2Message: MastraDBMessage = {
          id: 'msg-1',
          role: 'assistant',
          createdAt: new Date(),
          threadId,
          resourceId,
          content: {
            format: 2,
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: {
                  toolCallId: 'call-1',
                  toolName: 'test-tool',
                  step: 1,
                  state: 'result',
                  args: { param: 'value' },
                  result: { data: 'success' },
                },
              },
            ],
          },
        };

        list.add(v2Message, 'response');
        const v5Messages = list.get.all.aiV5.ui();

        // Find the tool part
        const toolPart = v5Messages[0].parts.find(
          p => p.type && typeof p.type === 'string' && p.type.startsWith('tool-'),
        );

        expect(toolPart).toMatchObject({
          type: 'tool-test-tool',
          toolCallId: 'call-1',
          input: { param: 'value' },
          output: { data: 'success' },
          state: 'output-available',
        });
      });

      it('should convert reasoning parts', () => {
        const list = new MessageList({ threadId, resourceId });
        const v2Message: MastraDBMessage = {
          id: 'msg-1',
          role: 'assistant',
          createdAt: new Date(),
          threadId,
          resourceId,
          content: {
            format: 2,
            parts: [
              {
                type: 'reasoning',
                reasoning: '',
                details: [
                  {
                    type: 'text',
                    text: 'Thinking about the problem...',
                  },
                ],
              },
            ],
          },
        };

        list.add(v2Message, 'response');
        const v5Messages = list.get.all.aiV5.ui();

        expect(v5Messages[0].parts[0]).toMatchObject({
          type: 'reasoning',
          text: 'Thinking about the problem...',
          state: 'done',
        });
      });

      it('should convert file parts with URL handling', () => {
        const list = new MessageList({ threadId, resourceId });
        const v2Message: MastraDBMessage = {
          id: 'msg-1',
          role: 'user',
          createdAt: new Date(),
          threadId,
          resourceId,
          content: {
            format: 2,
            parts: [
              {
                type: 'file',
                data: 'https://example.com/image.png',
                mimeType: 'image/png',
              },
            ],
          },
        };

        list.add(v2Message, 'input');
        const v5Messages = list.get.all.aiV5.ui();

        expect(v5Messages[0].parts[0]).toMatchObject({
          type: 'file',
          url: 'https://example.com/image.png',
          mediaType: 'image/png',
        });
      });
    });

    describe('V4 Core to V5 Model conversion', () => {
      it('should convert system messages correctly', () => {
        const list = new MessageList({ threadId, resourceId });
        list.addSystem('You are a helpful assistant');
        // Add a user message to avoid empty message list error
        list.add({ role: 'user', content: 'Hello' }, 'input');

        const v5Prompt = list.get.all.aiV5.prompt();
        expect(v5Prompt[0]).toMatchObject({
          role: 'system',
          content: 'You are a helpful assistant',
        });
      });

      it.skip('should convert tool calls from v4 to v5 format', () => {
        const list = new MessageList({ threadId, resourceId });
        const v4CoreMessage: AIV4CoreMessage = {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'test-tool',
              args: { param: 'value' }, // v4 uses args
            },
          ],
        };

        list.add(v4CoreMessage, 'response');
        const v5Model = list.get.all.aiV5.model();

        // TODO: This test is currently failing because tool-call parts
        // are converted to UI-style tool parts with 'input-available' state
        // which can't be converted to model messages by convertToModelMessages.
        // Need to handle tool-call parts differently in the conversion.
        expect(v5Model).toHaveLength(1);
        expect(v5Model[0].content).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'test-tool',
              input: { param: 'value' }, // v5 uses input
            }),
          ]),
        );
      });
    });
  });

  describe('AI SDK V5 API', () => {
    describe('list.get.all.aiV5.*', () => {
      it('model() should return AIV5 ModelMessages', () => {
        const list = new MessageList({ threadId, resourceId });
        list.add('User message', 'input');
        list.add({ role: 'assistant', content: 'Assistant response' }, 'response');

        const modelMessages = list.get.all.aiV5.model();

        expect(modelMessages).toHaveLength(2);
        expect(modelMessages[0].role).toBe('user');
        expect(modelMessages[1].role).toBe('assistant');

        // Verify the type structure matches AIV5 ModelMessage
        modelMessages.forEach(msg => {
          expect(msg).toHaveProperty('role');
          expect(msg).toHaveProperty('content');
        });
      });

      it('ui() should return AIV5 UIMessages', () => {
        const list = new MessageList({ threadId, resourceId });
        list.add('User message', 'input');

        const uiMessages = list.get.all.aiV5.ui();

        expect(uiMessages).toHaveLength(1);
        expect(uiMessages[0].role).toBe('user');

        // Find text part (there may be other parts like step-start)
        const textPart = uiMessages[0].parts.find(p => p.type === 'text');
        expect(textPart).toMatchObject({ type: 'text', text: 'User message' });
      });

      it('stamps parts added from response model messages', () => {
        const list = new MessageList({ threadId, resourceId });

        list.add(
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'hello' },
              { type: 'tool-call', toolCallId: 'call-1', toolName: 'weather', input: { city: 'SF' } },
            ],
          },
          'response',
        );

        const dbMessages = list.get.all.db();
        expect(dbMessages[0].content.parts).toEqual([
          expect.objectContaining({ type: 'text', createdAt: expect.any(Number) }),
          expect.objectContaining({ type: 'tool-invocation', createdAt: expect.any(Number) }),
        ]);
      });

      it('does not stamp parts loaded from memory', () => {
        const list = new MessageList({ threadId, resourceId });

        list.add(
          {
            id: 'msg-memory',
            role: 'assistant',
            createdAt: new Date('2026-04-06T00:00:00.000Z'),
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'from memory' }],
            },
          },
          'memory',
        );

        const dbMessages = list.get.all.db();
        expect(dbMessages[0].content.parts[0]).toMatchObject({ type: 'text', text: 'from memory' });
        expect((dbMessages[0].content.parts[0] as { createdAt?: number }).createdAt).toBeUndefined();
      });

      it('prompt() should include system messages', () => {
        const list = new MessageList({ threadId, resourceId });
        list.addSystem('System prompt');
        list.add('User message', 'input');

        const prompt = list.get.all.aiV5.prompt();

        expect(prompt).toHaveLength(2);
        expect(prompt[0]).toMatchObject({
          role: 'system',
          content: 'System prompt',
        });
        expect(prompt[1]).toMatchObject({
          role: 'user',
          content: expect.any(Array),
        });
      });

      it('prompt() should pass through empty message list unchanged', () => {
        const list = new MessageList({ threadId, resourceId });

        const prompt = list.get.all.aiV5.prompt();
        expect(prompt).toHaveLength(0);
      });

      it('prompt() should not insert a user turn before a leading assistant turn', () => {
        const list = new MessageList({ threadId, resourceId });
        list.add({ role: 'assistant', content: 'I am ready to help' }, 'response');

        const prompt = list.get.all.aiV5.prompt();

        expect(prompt).toHaveLength(1);
        expect(prompt[0]).toMatchObject({
          role: 'assistant',
          content: [{ type: 'text', text: 'I am ready to help' }],
        });
      });

      it('llmPrompt() should return proper LanguageModelV2Prompt format', async () => {
        const list = new MessageList({ threadId, resourceId });
        list.addSystem('System message');
        list.add('User input', 'input');
        list.add({ role: 'assistant', content: 'Response' }, 'response');

        const llmPrompt = await list.get.all.aiV5.llmPrompt();

        // llmPrompt returns messages array directly based on the implementation
        expect(Array.isArray(llmPrompt)).toBe(true);
        // Should have 3 messages: system, user, assistant (no injected user at end)
        expect(llmPrompt).toHaveLength(3);
        expect(llmPrompt[0].role).toBe('system');
        expect(llmPrompt[1].role).toBe('user');
        expect(llmPrompt[2].role).toBe('assistant');
      });
    });
  });

  describe('AI SDK V4 API', () => {
    describe('list.get.all.aiV4.*', () => {
      it('core() should return AIV4 CoreMessages', () => {
        const list = new MessageList({ threadId, resourceId });
        list.add('User message', 'input');
        list.add({ role: 'assistant', content: 'Assistant response' }, 'response');

        const coreMessages = list.get.all.aiV4.core();

        expect(coreMessages).toHaveLength(2);
        expect(coreMessages[0].role).toBe('user');
        expect(coreMessages[1].role).toBe('assistant');
      });

      it('ui() should return AIV4 UIMessages', () => {
        const list = new MessageList({ threadId, resourceId });
        list.add('User message', 'input');

        const uiMessages = list.get.all.aiV4.ui();

        expect(uiMessages).toHaveLength(1);
        expect(uiMessages[0].role).toBe('user');
        expect(uiMessages[0].content).toBe('User message');
      });

      it('prompt() should include system messages', () => {
        const list = new MessageList({ threadId, resourceId });
        list.addSystem('System prompt');
        list.add('User message', 'input');

        const prompt = list.get.all.aiV4.prompt();

        expect(prompt).toHaveLength(2);
        expect(prompt[0]).toMatchObject({
          role: 'system',
          content: 'System prompt',
        });
        expect(prompt[1]).toMatchObject({
          role: 'user',
          content: expect.any(Array),
        });
      });

      it('llmPrompt() should return proper LanguageModelV1Prompt format', () => {
        const list = new MessageList({ threadId, resourceId });
        list.addSystem('System message');
        list.add('User input', 'input');

        const llmPrompt = list.get.all.aiV4.llmPrompt();

        // llmPrompt returns messages array directly
        expect(Array.isArray(llmPrompt)).toBe(true);
        expect(llmPrompt).toHaveLength(2);
      });
    });

    describe('Deprecated method compatibility', () => {
      it('list.get.all.prompt() should delegate to aiV4.prompt()', () => {
        const list = new MessageList({ threadId, resourceId });
        list.addSystem('System');
        list.add('User', 'input');

        const deprecatedPrompt = list.get.all.prompt();
        const v4Prompt = list.get.all.aiV4.prompt();

        expect(deprecatedPrompt).toEqual(v4Prompt);
      });

      it('list.get.all.ui() should delegate to aiV4.ui()', () => {
        const list = new MessageList({ threadId, resourceId });
        list.add('Message', 'input');

        const deprecatedUI = list.get.all.ui();
        const v4UI = list.get.all.aiV4.ui();

        expect(deprecatedUI).toEqual(v4UI);
      });

      it('list.get.all.core() should delegate to aiV4.core()', () => {
        const list = new MessageList({ threadId, resourceId });
        list.add('Message', 'input');

        const deprecatedCore = list.get.all.core();
        const v4Core = list.get.all.aiV4.core();

        expect(deprecatedCore).toEqual(v4Core);
      });
    });
  });

  describe('Cross-Version Compatibility', () => {
    it('should handle v4 UIMessage → v5 ModelMessage conversion', () => {
      const list = new MessageList({ threadId, resourceId });

      const v4UIMessage: AIV4UIMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Hello from v4',
        parts: [{ type: 'text', text: 'Hello from v4' }],
        createdAt: new Date(),
      };

      list.add(v4UIMessage, 'input');

      const v5Model = list.get.all.aiV5.model();
      expect(v5Model).toHaveLength(1);
      expect(v5Model[0]).toMatchObject({
        role: 'user',
        content: [{ type: 'text', text: 'Hello from v4' }],
      });
    });

    it('should handle v5 UIMessage → v4 CoreMessage conversion', () => {
      const list = new MessageList({ threadId, resourceId });

      const v5UIMessage: AIV5UIMessage = {
        id: 'msg-1',
        role: 'user',
        parts: [{ type: 'text', text: 'Hello from v5' }],
      };

      list.add(v5UIMessage, 'input');

      const v4Core = list.get.all.aiV4.core();
      expect(v4Core).toHaveLength(1);
      expect(v4Core[0]).toMatchObject({
        role: 'user',
        content: [{ type: 'text', text: 'Hello from v5' }],
      });
    });

    it('should handle string message in both v4 and v5 formats', () => {
      const list = new MessageList({ threadId, resourceId });
      list.add('Simple string message', 'input');

      const v4Core = list.get.all.aiV4.core();
      const v5Model = list.get.all.aiV5.model();

      expect(v4Core[0].content).toEqual([{ type: 'text', text: 'Simple string message' }]);
      expect(v5Model[0].content).toEqual([expect.objectContaining({ type: 'text', text: 'Simple string message' })]);
    });

    it.skip('should handle v4 CoreMessage with tools → v5 with correct tool format', () => {
      const list = new MessageList({ threadId, resourceId });

      const v4CoreWithTool: AIV4CoreMessage = {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'calculator',
            args: { expression: '2+2' },
          },
        ],
      };

      list.add(v4CoreWithTool, 'response');

      const v5Model = list.get.all.aiV5.model();
      expect(v5Model[0].content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'calculator',
            input: { expression: '2+2' }, // args → input
          }),
        ]),
      );
    });

    it('should handle v5 ModelMessage with reasoning → v4 with correct format', () => {
      const list = new MessageList({ threadId, resourceId });

      // Add a v5 message with reasoning through the conversion pipeline
      const v2Message: MastraDBMessage = {
        id: 'msg-1',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'reasoning',
              reasoning: '',
              details: [
                {
                  type: 'text',
                  text: 'Let me think about this...',
                },
              ],
            },
            {
              type: 'text',
              text: 'The answer is 42',
            },
          ],
        },
      };

      list.add(v2Message, 'response');

      const v4Core = list.get.all.aiV4.core();
      expect(v4Core[0].content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'reasoning',
            text: 'Let me think about this...',
          }),
          expect.objectContaining({
            type: 'text',
            text: 'The answer is 42',
          }),
        ]),
      );
    });
  });

  describe('Image Handling', () => {
    it('should convert data URI images to url field for AI SDK V5', () => {
      const messageList = new MessageList();

      const imageDataUri =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

      messageList.add(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is in this image?' },
              { type: 'file', mimeType: 'image/png', data: imageDataUri },
            ],
          },
        ],
        'user',
      );

      const uiMessages = messageList.get.all.aiV5.ui();
      expect(uiMessages).toHaveLength(1);

      const filePart = uiMessages[0].parts.find(p => p.type === 'file');
      expect(filePart).toBeDefined();

      if (filePart?.type === 'file') {
        expect(filePart).toHaveProperty('url');
        expect(filePart).toHaveProperty('mediaType', 'image/png');
        expect((filePart as any).url).toBe(imageDataUri);
      }
    });

    it('should extract MIME type from data URI when not explicitly provided', () => {
      const messageList = new MessageList();
      const imageDataUri = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD//2Q==';

      messageList.add(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Analyze' },
              { type: 'file', data: imageDataUri, mimeType: 'image/jpeg' },
            ],
          },
        ],
        'user',
      );

      const uiMessages = messageList.get.all.aiV5.ui();
      const filePart = uiMessages[0].parts.find(p => p.type === 'file');

      if (filePart?.type === 'file') {
        expect(filePart.mediaType).toBe('image/jpeg');
        expect((filePart as any).url).toContain('data:image/jpeg;base64,');
      }
    });

    it('should handle raw base64 data correctly', () => {
      const messageList = new MessageList();
      const rawBase64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

      messageList.add(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Analyze this' },
              { type: 'file', mimeType: 'image/png', data: rawBase64 },
            ],
          },
        ],
        'user',
      );

      const uiMessages = messageList.get.all.aiV5.ui();
      const filePart = uiMessages[0].parts.find(p => p.type === 'file');

      if (filePart?.type === 'file') {
        expect((filePart as any).url).toContain(`data:image/png;base64,${rawBase64}`);
        expect(filePart.mediaType).toBe('image/png');
      }
    });

    it('should handle binary data (Uint8Array) correctly', () => {
      const messageList = new MessageList();
      const binaryData = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]); // PNG header bytes

      messageList.add(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Process this image' },
              { type: 'file', mimeType: 'image/png', data: binaryData },
            ],
          },
        ],
        'user',
      );

      const uiMessages = messageList.get.all.aiV5.ui();
      const filePart = uiMessages[0].parts.find(p => p.type === 'file');

      if (filePart?.type === 'file') {
        expect(typeof (filePart as any).url).toBe('string');
        expect((filePart as any).url).toContain('data:image/png;base64,');
        expect(filePart.mediaType).toBe('image/png');
      }
    });

    it('should preserve external URLs in url field', () => {
      const messageList = new MessageList();

      messageList.add(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look at this' },
              { type: 'file', mimeType: 'image/jpeg', data: new URL('https://example.com/image.jpg') },
            ],
          },
        ],
        'user',
      );

      const uiMessages = messageList.get.all.aiV5.ui();
      const filePart = uiMessages[0].parts.find(p => p.type === 'file');

      if (filePart?.type === 'file') {
        expect(filePart).toHaveProperty('url', 'https://example.com/image.jpg');
        expect(filePart).not.toHaveProperty('data');
      }
    });

    it('should preserve external URLs without wrapping them as data URIs', () => {
      const messageList = new MessageList();
      const imageUrl = 'https://httpbin.org/image/png';

      // This mimics what happens when messages containing file parts with URLs
      // are converted to AI SDK v5 format
      const v2Message: MastraDBMessage = {
        id: 'test-msg-1',
        role: 'user',
        content: {
          format: 2,
          parts: [
            { type: 'text', text: 'Describe this image' },
            { type: 'file', mimeType: 'image/png', data: imageUrl },
          ],
        },
        createdAt: new Date(),
        resourceId: 'test-resource',
        threadId: 'test-thread',
      };

      messageList.add(v2Message, 'user');

      // Get V5 UI messages (used for message processing)
      const v5UiMessages = messageList.get.all.aiV5.ui();
      const v5UiFilePart = v5UiMessages[0].parts.find((p: any) => p.type === 'file');

      if (v5UiFilePart?.type === 'file') {
        expect(v5UiFilePart.url).toBe(imageUrl);
        // It should NOT be wrapped as a malformed data URI
        expect(v5UiFilePart.url).not.toContain('data:image/png;base64,https://');
      }

      // Get V2 messages back (this is what InputProcessors receive)
      const v2Messages = messageList.get.all.db();
      const v2FilePart = v2Messages[0].content.parts?.find((p: any) => p.type === 'file');

      // The URL should remain unchanged when converting back to V2
      if (v2FilePart?.type === 'file') {
        expect(v2FilePart.data).toBe(imageUrl);
        // It should NOT be a malformed data URI
        expect(v2FilePart.data).not.toContain('data:image/png;base64,https://');
      }

      // Get V5 UI messages (used for AI SDK v5 output)
      const v5UIMessages = messageList.get.all.aiV5.ui();
      const v5FilePart = v5UIMessages[0].parts.find(p => p.type === 'file');

      // The URL should be in the url field, not wrapped as data URI
      if (v5FilePart?.type === 'file') {
        expect((v5FilePart as any).url).toBe(imageUrl);
        // It should NOT be a malformed data URI
        expect((v5FilePart as any).url).not.toContain('data:image/png;base64,https://');
      }

      // Get V5 Model messages (what gets sent to the LLM via AI SDK)
      const v5ModelMessages = messageList.get.all.aiV5.model();
      const v5ModelContent = v5ModelMessages[0].content;

      // Check the model message content
      if (Array.isArray(v5ModelContent)) {
        const filePart = v5ModelContent.find((p: any) => p.type === 'file');
        if (filePart) {
          expect((filePart as any).data).toBe(imageUrl);
          // It should NOT be a malformed data URI
          expect((filePart as any).data).not.toContain('data:image/png;base64,https://');
        }
      }
    });

    // Tests for Issue #7362 - Ensure URL strings and base64 data are handled correctly
    describe('Issue #7362 - File part handling for AI SDK V5', () => {
      it('should handle URL strings in file parts without base64 decoding errors', () => {
        const messageList = new MessageList();
        const testUrl = 'https://unauthorized-site.com/avatars/test.png';

        // This should NOT throw: AI_InvalidDataContentError
        expect(() => {
          messageList.add(
            [
              {
                role: 'user',
                content: [
                  { type: 'text', text: 'process this image' },
                  {
                    type: 'file',
                    data: testUrl,
                    mimeType: 'image/png',
                  },
                ],
              },
            ],
            'user',
          );
        }).not.toThrow();

        // Verify the URL is properly handled
        const v5UI = messageList.get.all.aiV5.ui();
        const filePart = v5UI[0].parts.find(p => p.type === 'file');

        if (filePart?.type === 'file') {
          // URLs should remain as URLs, not be treated as base64
          expect((filePart as any).url).toBe(testUrl);
          expect(filePart.mediaType).toBe('image/png');
        }
      });

      it('should correctly convert base64 data URIs for file parts', () => {
        const messageList = new MessageList();
        const base64DataUri =
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

        messageList.add(
          [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'process this base64 image' },
                {
                  type: 'file',
                  data: base64DataUri,
                  mimeType: 'image/png',
                },
              ],
            },
          ],
          'user',
        );

        const v5UI = messageList.get.all.aiV5.ui();
        const filePart = v5UI[0].parts.find(p => p.type === 'file');

        if (filePart?.type === 'file') {
          expect((filePart as any).url).toBe(base64DataUri);
          expect(filePart.mediaType).toBe('image/png');
        }
      });

      it('should handle multiple file parts with mixed data types', () => {
        const messageList = new MessageList();
        const httpUrl = 'https://example.com/image1.png';
        const base64DataUri =
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
        const rawBase64 = 'aGVsbG8gd29ybGQ=';

        messageList.add(
          [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'process these images' },
                {
                  type: 'file',
                  data: httpUrl,
                  mimeType: 'image/png',
                },
                {
                  type: 'file',
                  data: base64DataUri,
                  mimeType: 'image/png',
                },
                {
                  type: 'file',
                  data: rawBase64,
                  mimeType: 'text/plain',
                },
              ],
            },
          ],
          'user',
        );

        const v5UI = messageList.get.all.aiV5.ui();
        const fileParts = v5UI[0].parts.filter(p => p.type === 'file');

        // Should have all three file parts converted correctly
        expect(fileParts).toHaveLength(3);

        // Each should have appropriate url field
        fileParts.forEach(part => {
          if (part.type === 'file') {
            expect(part).toHaveProperty('url');
            expect(part).toHaveProperty('mediaType');
          }
        });
      });
    });
  });

  describe('Edge Cases', () => {
    it('should pass through empty message list unchanged with prompt methods', () => {
      const list = new MessageList({ threadId, resourceId });

      // Both v4 and v5 should pass through empty list
      const v4Prompt = list.get.all.aiV4.prompt();
      expect(v4Prompt).toHaveLength(0);

      const v5Prompt = list.get.all.aiV5.prompt();
      expect(v5Prompt).toHaveLength(0);
    });

    it('should throw error for system messages with wrong role', () => {
      const list = new MessageList({ threadId, resourceId });

      expect(() => {
        list.add({ role: 'user', content: 'Not a system message' } as any, 'system');
      }).toThrow();
    });

    it('should handle messages with only assistant role', () => {
      const list = new MessageList({ threadId, resourceId });
      list.add({ role: 'assistant', content: 'Assistant only' }, 'response');

      const v4Prompt = list.get.all.aiV4.prompt();
      const v5Prompt = list.get.all.aiV5.prompt();

      expect(v4Prompt.map(m => m.role)).toEqual(['assistant']);
      expect(v5Prompt.map(m => m.role)).toEqual(['assistant']);
    });

    it('should handle tool invocations with missing fields gracefully', () => {
      const list = new MessageList({ threadId, resourceId });

      const incompleteToolMessage: MastraDBMessage = {
        id: 'msg-1',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-1',
                toolName: 'test-tool',
                step: 1,
                state: 'call',
                args: {}, // Empty args
              },
            },
          ],
        },
      };

      list.add(incompleteToolMessage, 'response');

      const v5UI = list.get.all.aiV5.ui();
      // Find the tool part (may not be first)
      const toolPart = v5UI[0].parts.find(p => p.type && typeof p.type === 'string' && p.type.startsWith('tool-'));

      expect(toolPart).toMatchObject({
        type: 'tool-test-tool',
        toolCallId: 'call-1',
        input: {},
        state: 'input-available', // Correct v5 state
      });
    });

    it('should filter out empty reasoning parts', () => {
      const list = new MessageList({ threadId, resourceId });

      const messageWithEmptyReasoning: MastraDBMessage = {
        id: 'msg-1',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'reasoning',
              reasoning: '',
              details: [], // Empty reasoning
            },
            {
              type: 'text',
              text: 'Actual content',
            },
          ],
        },
      };

      list.add(messageWithEmptyReasoning, 'response');

      const v4Core = list.get.all.aiV4.core();
      // Empty reasoning should be filtered out in conversion
      expect(v4Core[0].content).toHaveLength(1);
      expect(v4Core[0].content[0]).toMatchObject({
        type: 'text',
        text: 'Actual content',
      });
    });

    it('should preserve message order in conversions', () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('First user message', 'input');
      list.add({ role: 'assistant', content: 'First response' }, 'response');
      list.add('Second user message', 'input');
      list.add({ role: 'assistant', content: 'Second response' }, 'response');

      const v4Core = list.get.all.aiV4.core();
      const v5Model = list.get.all.aiV5.model();

      expect(v4Core).toHaveLength(4);
      expect(v5Model).toHaveLength(4);

      // Check order is preserved
      expect(v4Core[0].role).toBe('user');
      expect(v4Core[1].role).toBe('assistant');
      expect(v4Core[2].role).toBe('user');
      expect(v4Core[3].role).toBe('assistant');

      expect(v5Model[0].role).toBe('user');
      expect(v5Model[1].role).toBe('assistant');
      expect(v5Model[2].role).toBe('user');
      expect(v5Model[3].role).toBe('assistant');
    });

    describe('Provider metadata preservation', () => {
      it('should preserve providerMetadata on file parts during V5 UI -> V2 -> V5 UI roundtrip', () => {
        const list = new MessageList({ threadId, resourceId });

        const providerMetadata = {
          custom: {
            value: 'metadata',
          },
          someValue: {
            value: 123,
          },
        };
        const v5UIMessage: AIV5UIMessage = {
          id: 'msg-1',
          role: 'user',
          parts: [
            {
              type: 'file',
              url: 'https://example.com/image.png',
              mediaType: 'image/png',
              providerMetadata,
            },
          ],
        };

        list.add(v5UIMessage, 'input');

        // Get V2 messages and check providerMetadata was preserved
        const v2Messages = list.get.all.db();
        expect(v2Messages).toHaveLength(1);
        const filePart = v2Messages[0].content.parts.find(p => p.type === 'file');
        expect(filePart).toBeDefined();
        expect(filePart?.providerMetadata).toEqual(providerMetadata);

        // Convert back to V5 UI and check providerMetadata is still there
        const v5UIBack = list.get.all.aiV5.ui();
        expect(v5UIBack).toHaveLength(1);
        const v5FilePart = v5UIBack[0].parts.find(p => p.type === 'file');
        expect(v5FilePart).toBeDefined();
        expect(v5FilePart?.providerMetadata).toEqual(
          expect.objectContaining({
            ...providerMetadata,
            mastra: { createdAt: expect.any(Number) },
          }),
        );
      });

      it('should preserve providerMetadata on text parts during V5 UI -> V2 -> V5 UI roundtrip', () => {
        const list = new MessageList({ threadId, resourceId });
        const providerMetadata = {
          modelUsed: { value: 'gpt-4' },
          temperature: { value: 0.7 },
        };

        const v5UIMessage: AIV5UIMessage = {
          id: 'msg-1',
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text: 'Hello world',
              providerMetadata,
            },
          ],
        };

        list.add(v5UIMessage, 'response');

        // Get V2 messages and check providerMetadata was preserved
        const v2Messages = list.get.all.db();
        expect(v2Messages).toHaveLength(1);
        const textPart = v2Messages[0].content.parts.find(p => p.type === 'text');
        expect(textPart).toBeDefined();
        expect(textPart?.providerMetadata).toEqual(providerMetadata);

        // Convert back to V5 UI and check providerMetadata is still there
        const v5UIBack = list.get.all.aiV5.ui();
        expect(v5UIBack).toHaveLength(1);
        const v5TextPart = v5UIBack[0].parts.find(p => p.type === 'text');
        expect(v5TextPart).toBeDefined();
        expect(v5TextPart?.providerMetadata).toEqual(
          expect.objectContaining({
            ...providerMetadata,
            mastra: { createdAt: expect.any(Number) },
          }),
        );
      });

      it('should preserve providerMetadata on reasoning parts during V5 UI -> V2 -> V5 UI roundtrip', () => {
        const list = new MessageList({ threadId, resourceId });

        const providerMetadata = {
          thinkingModel: { value: 'o1-preview' },
          thinkingTime: { value: 2500 },
        };

        const v5UIMessage: AIV5UIMessage = {
          id: 'msg-1',
          role: 'assistant',
          parts: [
            {
              type: 'reasoning',
              text: 'Let me think about this...',
              providerMetadata,
            },
          ],
        };

        list.add(v5UIMessage, 'response');

        // Get V2 messages and check providerMetadata was preserved
        const v2Messages = list.get.all.db();
        expect(v2Messages).toHaveLength(1);
        const reasoningPart = v2Messages[0].content.parts.find(p => p.type === 'reasoning');
        expect(reasoningPart).toBeDefined();
        expect(reasoningPart?.providerMetadata).toEqual(providerMetadata);

        // Convert back to V5 UI and check providerMetadata is still there
        const v5UIBack = list.get.all.aiV5.ui();
        expect(v5UIBack).toHaveLength(1);
        const v5ReasoningPart = v5UIBack[0].parts.find(p => p.type === 'reasoning');
        expect(v5ReasoningPart).toBeDefined();
        expect(v5ReasoningPart?.providerMetadata).toEqual(
          expect.objectContaining({
            ...providerMetadata,
            mastra: { createdAt: expect.any(Number) },
          }),
        );
      });

      it('should preserve callProviderMetadata on tool invocations during V5 UI -> V2 -> V5 UI roundtrip', () => {
        const list = new MessageList({ threadId, resourceId });

        const callProviderMetadata = {
          toolVersion: { value: '1.0' },
          executionTime: { value: 100 },
        };

        const v5UIMessage: AIV5UIMessage = {
          id: 'msg-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-test_tool',
              toolCallId: 'call-1',
              state: 'output-available',
              input: { param: 'value' },
              output: { result: 'success' },
              callProviderMetadata,
            },
          ],
        };

        list.add(v5UIMessage, 'response');

        // Get V2 messages and check callProviderMetadata was preserved on tool-invocation
        const v2Messages = list.get.all.db();
        expect(v2Messages).toHaveLength(1);
        const toolPart = v2Messages[0].content.parts.find(p => p.type === 'tool-invocation');
        expect(toolPart).toBeDefined();
        expect(toolPart?.providerMetadata).toEqual(callProviderMetadata);

        // Convert back to V5 UI and check callProviderMetadata is still there
        const v5UIBack = list.get.all.aiV5.ui();
        expect(v5UIBack).toHaveLength(1);
        const v5ToolPart = v5UIBack[0].parts.find(p => p.type === 'tool-test_tool');
        expect(v5ToolPart).toBeDefined();
        if (!isToolUIPart(v5ToolPart!) || !(`callProviderMetadata` in v5ToolPart)) {
          throw new Error(`should be a tool part with callProviderMetadata`);
        }
        expect(v5ToolPart?.callProviderMetadata).toEqual(
          expect.objectContaining({
            ...callProviderMetadata,
            mastra: { createdAt: expect.any(Number) },
          }),
        );
      });

      it('should preserve providerMetadata on source-url parts during V5 UI -> V2 -> V5 UI roundtrip', () => {
        const list = new MessageList({ threadId, resourceId });

        const fetchTime = Date.now();
        const providerMetadata = {
          fetchTime: { value: fetchTime },
          contentType: { value: 'text/html' },
        };

        const v5UIMessage: AIV5UIMessage = {
          id: 'msg-1',
          role: 'assistant',
          parts: [
            {
              type: 'source-url',
              url: 'https://example.com/doc',
              sourceId: 'doc-1',
              providerMetadata,
            },
          ],
        };

        list.add(v5UIMessage, 'response');

        // Get V2 messages and check providerMetadata was preserved
        const v2Messages = list.get.all.db();
        expect(v2Messages).toHaveLength(1);
        const sourcePart = v2Messages[0].content.parts.find(p => p.type === 'source');
        expect(sourcePart).toBeDefined();
        expect(sourcePart?.providerMetadata).toEqual(providerMetadata);

        // Convert back to V5 UI and check providerMetadata is still there
        const v5UIBack = list.get.all.aiV5.ui();
        expect(v5UIBack).toHaveLength(1);
        const v5SourcePart = v5UIBack[0].parts.find(p => p.type === 'source-url');
        expect(v5SourcePart).toBeDefined();
        expect(v5SourcePart?.providerMetadata).toEqual(
          expect.objectContaining({
            ...providerMetadata,
            mastra: { createdAt: expect.any(Number) },
          }),
        );
      });

      it('should preserve providerMetadata when mixing multiple part types', () => {
        const list = new MessageList({ threadId, resourceId });

        const textProviderMetadata = { textMeta: { value: true } };
        const fileProviderMetadata = { fileMeta: { value: true } };
        const reasoningProviderMetadata = { reasoningMeta: { value: true } };

        const v5UIMessage: AIV5UIMessage = {
          id: 'msg-1',
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text: 'Here is the result:',
              providerMetadata: textProviderMetadata,
            },
            {
              type: 'file',
              url: 'data:image/png;base64,abc123',
              mediaType: 'image/png',
              providerMetadata: fileProviderMetadata,
            },
            {
              type: 'reasoning',
              text: 'Thinking...',
              providerMetadata: reasoningProviderMetadata,
            },
          ],
        };

        list.add(v5UIMessage, 'response');

        // Get V2 messages and verify all providerMetadata preserved
        const v2Messages = list.get.all.db();
        const parts = v2Messages[0].content.parts;

        const textPart = parts.find(p => p.type === 'text');
        expect(textPart?.providerMetadata).toEqual(textProviderMetadata);

        const filePart = parts.find(p => p.type === 'file');
        expect(filePart?.providerMetadata).toEqual(fileProviderMetadata);

        const reasoningPart = parts.find(p => p.type === 'reasoning');
        expect(reasoningPart?.providerMetadata).toEqual(reasoningProviderMetadata);

        // Convert back to V5 UI and verify all metadata still there
        const v5UIBack = list.get.all.aiV5.ui();
        const v5Parts = v5UIBack[0].parts;

        const v5TextPart = v5Parts.find(p => p.type === 'text');
        expect(v5TextPart?.providerMetadata).toEqual(
          expect.objectContaining({
            ...textProviderMetadata,
            mastra: { createdAt: expect.any(Number) },
          }),
        );

        const v5FilePart = v5Parts.find(p => p.type === 'file');
        expect(v5FilePart?.providerMetadata).toEqual(
          expect.objectContaining({
            ...fileProviderMetadata,
            mastra: { createdAt: expect.any(Number) },
          }),
        );

        const v5ReasoningPart = v5Parts.find(p => p.type === 'reasoning');
        expect(v5ReasoningPart?.providerMetadata).toEqual(
          expect.objectContaining({
            ...reasoningProviderMetadata,
            mastra: { createdAt: expect.any(Number) },
          }),
        );
      });
    });
  });

  describe('data-* parts handling', () => {
    it('should preserve data-* parts when message is detected as V4 (text + data-* only)', () => {
      // This message has no V5-specific characteristics, so it's treated as V4
      // and parts are passed through without filtering - this works correctly
      const list = new MessageList({ threadId, resourceId });

      const message: AIV5UIMessage = {
        id: 'msg-v4-path',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Running task...' },
          {
            type: 'data-progress',
            data: { taskName: 'first-task', step: 1, progress: 33 },
          } as any,
        ],
      };

      list.add(message, 'response');

      const dbMessages = list.get.all.db();
      const dataProgressParts = dbMessages[0].content.parts.filter((p: any) => p.type?.startsWith('data-'));

      expect(dataProgressParts.length).toBe(1);
      expect(dataProgressParts[0]).toMatchObject({
        type: 'data-progress',
        data: { taskName: 'first-task', step: 1, progress: 33 },
      });
    });

    it('should preserve data-* parts when message has V5 tool parts', () => {
      const list = new MessageList({ threadId, resourceId });

      const v5Message: AIV5UIMessage = {
        id: 'msg-v5-with-data',
        role: 'assistant',
        parts: [
          {
            type: 'tool-test-tool', // V5 tool part format
            toolCallId: 'call-1',
            state: 'output-available',
            input: { param: 'value' },
            output: { result: 'success' },
          } as any,
          { type: 'text', text: 'Task running...' },
          {
            type: 'data-progress',
            data: { taskName: 'first-task', step: 1, progress: 33, status: 'in-progress' },
          } as any,
          {
            type: 'data-progress',
            data: { taskName: 'first-task', step: 2, progress: 66, status: 'in-progress' },
          } as any,
          {
            type: 'data-progress',
            data: { taskName: 'first-task', step: 3, progress: 99, status: 'complete' },
          } as any,
          { type: 'text', text: 'Task completed!' },
        ],
      };

      list.add(v5Message, 'response');

      const dbMessages = list.get.all.db();
      expect(dbMessages).toHaveLength(1);

      const dataProgressParts = dbMessages[0].content.parts.filter((p: any) => p.type?.startsWith('data-'));

      expect(dataProgressParts.length).toBe(3);
      expect(dataProgressParts[0]).toMatchObject({
        type: 'data-progress',
        data: { taskName: 'first-task', step: 1, progress: 33, status: 'in-progress' },
      });
    });

    it('should preserve custom data-* part types in V5 messages', () => {
      const list = new MessageList({ threadId, resourceId });

      const v5Message: AIV5UIMessage = {
        id: 'msg-custom-data-v5',
        role: 'assistant',
        parts: [
          {
            type: 'tool-analytics-tool',
            toolCallId: 'call-2',
            state: 'output-available',
            input: {},
            output: { tracked: true },
          } as any,
          { type: 'text', text: 'Hello' },
          { type: 'data-custom', data: { foo: 'bar' } } as any,
          { type: 'data-analytics', data: { event: 'click', count: 5 } } as any,
        ],
      };

      list.add(v5Message, 'response');

      const dbMessages = list.get.all.db();
      const customParts = dbMessages[0].content.parts.filter((p: any) => p.type?.startsWith('data-'));

      expect(customParts.length).toBe(2);
      expect(customParts[0]).toMatchObject({ type: 'data-custom', data: { foo: 'bar' } });
      expect(customParts[1]).toMatchObject({ type: 'data-analytics', data: { event: 'click', count: 5 } });
    });

    it('should roundtrip data-* parts through V5 UI -> V2 DB -> V5 UI conversion', () => {
      const list = new MessageList({ threadId, resourceId });

      // Add V5 message with tool part and data-* parts
      const originalMessage: AIV5UIMessage = {
        id: 'msg-roundtrip',
        role: 'assistant',
        parts: [
          {
            type: 'tool-progress-tool',
            toolCallId: 'call-1',
            state: 'output-available',
            input: { task: 'test' },
            output: { success: true },
          } as any,
          { type: 'text', text: 'Progress update' },
          { type: 'data-progress', data: { step: 1, total: 3 } } as any,
        ],
      };

      list.add(originalMessage, 'response');

      // Convert back to V5 UI format
      const v5Messages = list.get.all.aiV5.ui();
      expect(v5Messages).toHaveLength(1);

      // Find the data-progress part in the converted message
      const dataProgressPart = v5Messages[0].parts.find((p: any) => p.type === 'data-progress');

      expect(dataProgressPart).toBeDefined();
      expect((dataProgressPart as any)?.data).toEqual({ step: 1, total: 3 });
    });
  });

  describe('toModelOutput support', () => {
    it('should use stored modelOutput from providerMetadata in llmPrompt', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('What is the weather?', 'input');

      // Message with toModelOutput result stored at creation time on providerMetadata.mastra.modelOutput
      const toolResultMessage: MastraDBMessage = {
        id: 'msg-tool',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-1',
                toolName: 'getWeather',
                state: 'result',
                args: { city: 'NYC' },
                result: { temperature: 72, humidity: 45, conditions: 'sunny', forecast: [1, 2, 3, 4, 5] },
              },
              providerMetadata: {
                mastra: {
                  modelOutput: { type: 'text', value: 'Temperature: 72°F, sunny' },
                },
              },
            },
          ],
        },
      };

      list.add(toolResultMessage, 'response');

      // llmPrompt should use the stored modelOutput, not the raw result
      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      expect(toolRole).toBeDefined();
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output.type).toBe('text');
      expect(toolResultPart.output.value).toBe('Temperature: 72°F, sunny');
    });

    it('should map each modelOutput to its own occurrence when a toolCallId is reused (#31609)', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Search twice', 'input');

      // Two finished calls that a gateway numbered the same, each with its own mapped output.
      const reusedIdMessage: MastraDBMessage = {
        id: 'msg-reused-id',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            { type: 'step-start' },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-0',
                toolName: 'search',
                state: 'result',
                args: { q: 'a' },
                result: { raw: 'a-raw' },
              },
              providerMetadata: { mastra: { modelOutput: { type: 'text', value: 'first-output' } } },
            },
            { type: 'step-start' },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-0',
                toolName: 'search',
                state: 'result',
                args: { q: 'b' },
                result: { raw: 'b-raw' },
              },
              providerMetadata: { mastra: { modelOutput: { type: 'text', value: 'second-output' } } },
            },
          ],
        },
      };

      list.add(reusedIdMessage, 'response');

      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolResultOutputs = prompt
        .filter(m => m.role === 'tool')
        .flatMap(m => (m as any).content as any[])
        .filter(part => part.type === 'tool-result')
        .map(part => part.output?.value);
      expect(toolResultOutputs).toEqual(['first-output', 'second-output']);
    });

    it('should keep the raw result for a reused toolCallId occurrence that has no modelOutput (#31609)', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Search twice', 'input');

      // The first occurrence has no mapping, the second does. The unmapped one must reach the model as
      // its raw result instead of borrowing the mapped output of the occurrence that follows it.
      const reusedIdMessage: MastraDBMessage = {
        id: 'msg-reused-id-sparse',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            { type: 'step-start' },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-0',
                toolName: 'search',
                state: 'result',
                args: { q: 'a' },
                result: { raw: 'a-raw' },
              },
            },
            { type: 'step-start' },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-0',
                toolName: 'search',
                state: 'result',
                args: { q: 'b' },
                result: { raw: 'b-raw' },
              },
              providerMetadata: { mastra: { modelOutput: { type: 'text', value: 'mapped-b' } } },
            },
          ],
        },
      };

      list.add(reusedIdMessage, 'response');

      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolResultOutputs = prompt
        .filter(m => m.role === 'tool')
        .flatMap(m => (m as any).content as any[])
        .filter(part => part.type === 'tool-result')
        .map(part => part.output?.value ?? part.output);
      // The unmapped occurrence keeps the conversion's raw output, not the sibling's mapped value.
      expect(toolResultOutputs[0]).not.toEqual('mapped-b');
      expect(toolResultOutputs[1]).toEqual('mapped-b');
    });

    it('should hold a slot for a failed or declined occurrence of a reused toolCallId (#31609)', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Search three times', 'input');

      // A failure and a decline also reach the model as tool results of their own, so both hold a slot:
      // the finished occurrence's mapped output must stay on the finished occurrence.
      const reusedIdMessage: MastraDBMessage = {
        id: 'msg-reused-id-error',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            { type: 'step-start' },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-0',
                toolName: 'search',
                state: 'output-error',
                args: { q: 'a' },
                errorText: 'boom',
              },
            },
            { type: 'step-start' },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-0',
                toolName: 'search',
                state: 'output-denied',
                args: { q: 'b' },
                approval: { id: 'approval-1', approved: false, reason: 'needs review' },
              },
            },
            { type: 'step-start' },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-0',
                toolName: 'search',
                state: 'result',
                args: { q: 'c' },
                result: { raw: 'c-raw' },
              },
              providerMetadata: { mastra: { modelOutput: { type: 'text', value: 'mapped-c' } } },
            },
          ],
        },
      };

      list.add(reusedIdMessage, 'response');

      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolResultOutputs = prompt
        .filter(m => m.role === 'tool')
        .flatMap(m => (m as any).content as any[])
        .filter(part => part.type === 'tool-result')
        .map(part => part.output?.value ?? part.output);
      expect(toolResultOutputs).toHaveLength(3);
      // The failed and declined occurrences keep their own error outputs ...
      expect(toolResultOutputs[0]).not.toEqual('mapped-c');
      expect(toolResultOutputs[1]).not.toEqual('mapped-c');
      // ... and the finished one keeps its mapped output.
      expect(toolResultOutputs[2]).toEqual('mapped-c');
    });

    it('should keep a later mapped output off a suspended call\u2019s pending placeholder (#31609)', async () => {
      // With suspended calls kept, an unpaired suspended call is emitted as a `{status:'pending'}`
      // placeholder, which holds a slot of its own. When a later step reuses the id with a mapped
      // output, that mapping must land on the later occurrence, not slide onto the placeholder.
      const list = new MessageList({ threadId, resourceId, filterIncompleteToolCalls: false });

      list.add('Do the thing', 'input');

      const suspended: MastraDBMessage = {
        id: 'msg-suspended',
        role: 'assistant',
        createdAt: new Date(Date.now() - 20_000),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: { toolCallId: 'call-0', toolName: 'doThing', state: 'call', args: { q: 'a' } },
            },
          ],
        },
      };

      // An unrelated result so the suspended call-0 is not paired by a following tool message and
      // therefore receives a placeholder.
      const unrelated: MastraDBMessage = {
        id: 'msg-unrelated',
        role: 'assistant',
        createdAt: new Date(Date.now() - 15_000),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'other-1',
                toolName: 'other',
                state: 'result',
                args: { q: 'x' },
                result: { raw: 'other-raw' },
              },
            },
          ],
        },
      };

      // A later step reuses call-0 with its own mapped output.
      const later: MastraDBMessage = {
        id: 'msg-later',
        role: 'assistant',
        createdAt: new Date(Date.now() - 10_000),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-0',
                toolName: 'doThing',
                state: 'result',
                args: { q: 'b' },
                result: { raw: 'later-raw' },
              },
              providerMetadata: { mastra: { modelOutput: { type: 'text', value: 'mapped-later' } } },
            },
          ],
        },
      };

      list.add(suspended, 'response');
      list.add(unrelated, 'response');
      list.add(later, 'response');

      const prompt = await list.get.all.aiV5.llmPrompt();
      const call0Outputs = prompt
        .filter(m => m.role === 'tool')
        .flatMap(m => (m as any).content as any[])
        .filter(part => part.type === 'tool-result' && part.toolCallId === 'call-0')
        .map(part => part.output?.value ?? part.output);

      expect(call0Outputs).toHaveLength(2);
      // The suspended call's placeholder stays a pending placeholder ...
      expect(call0Outputs[0]).toEqual({ status: 'pending' });
      // ... and the later occurrence keeps its own mapped output.
      expect(call0Outputs[1]).toEqual('mapped-later');
    });

    it('should keep a later mapped output off a suspended call\u2019s placeholder in the adjacent step (#31609)', async () => {
      // Same reuse as above, but the later occurrence's result sits in the message immediately after
      // the suspended call. A call is paired only by a result in its own message, so a result in the
      // next message is a different occurrence's outcome and must not suppress the placeholder.
      const list = new MessageList({ threadId, resourceId, filterIncompleteToolCalls: false });

      list.add('Do the thing', 'input');

      const suspended: MastraDBMessage = {
        id: 'msg-suspended',
        role: 'assistant',
        createdAt: new Date(Date.now() - 20_000),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: { toolCallId: 'call-0', toolName: 'doThing', state: 'call', args: { q: 'a' } },
            },
          ],
        },
      };

      // The next message reuses call-0 with its own mapped output; it is not this call's pair.
      const later: MastraDBMessage = {
        id: 'msg-later',
        role: 'assistant',
        createdAt: new Date(Date.now() - 10_000),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-0',
                toolName: 'doThing',
                state: 'result',
                args: { q: 'b' },
                result: { raw: 'later-raw' },
              },
              providerMetadata: { mastra: { modelOutput: { type: 'text', value: 'mapped-later' } } },
            },
          ],
        },
      };

      list.add(suspended, 'response');
      list.add(later, 'response');

      const prompt = await list.get.all.aiV5.llmPrompt();
      const call0Outputs = prompt
        .filter(m => m.role === 'tool')
        .flatMap(m => (m as any).content as any[])
        .filter(part => part.type === 'tool-result' && part.toolCallId === 'call-0')
        .map(part => part.output?.value ?? part.output);

      expect(call0Outputs).toHaveLength(2);
      // The suspended call still gets its own pending placeholder ...
      expect(call0Outputs[0]).toEqual({ status: 'pending' });
      // ... and the later occurrence keeps its own mapped output.
      expect(call0Outputs[1]).toEqual('mapped-later');
    });

    it('should preserve raw result in stored messages when modelOutput is set', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Call a tool', 'input');

      const toolResultMessage: MastraDBMessage = {
        id: 'msg-tool-2',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-2',
                toolName: 'fetchData',
                state: 'result',
                args: { url: 'https://example.com' },
                result: { status: 200, body: 'lots of data here' },
              },
              providerMetadata: {
                mastra: {
                  modelOutput: { type: 'text', value: 'Data fetched successfully' },
                },
              },
            },
          ],
        },
      };

      list.add(toolResultMessage, 'response');

      // llmPrompt should use stored modelOutput
      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output.type).toBe('text');
      expect(toolResultPart.output.value).toBe('Data fetched successfully');

      // But the raw DB messages should still have the original result
      const dbMessages = list.get.all.db();
      const toolDbMsg = dbMessages.find(m => m.content.parts?.some((p: any) => p.type === 'tool-invocation'));
      const toolPart = toolDbMsg?.content.parts?.find((p: any) => p.type === 'tool-invocation') as any;
      expect(toolPart.toolInvocation.result).toEqual({ status: 200, body: 'lots of data here' });
    });

    it('should apply modelOutput from providerOptions on ingested AIV5 tool-result parts (client tool continuation)', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Take a screenshot', 'input');

      // Mirrors the continuation message a client tool sends back over HTTP:
      // raw result in output, toModelOutput result in providerOptions.mastra.modelOutput
      const continuationMessage: AIV5ModelMessage = {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-client-1',
            toolName: 'screenshotTool',
            input: { url: 'https://example.com' },
          },
          {
            type: 'tool-result',
            toolCallId: 'call-client-1',
            toolName: 'screenshotTool',
            output: { type: 'json', value: { ok: true, _b64: 'base64imagedata' } },
            providerOptions: {
              mastra: {
                modelOutput: {
                  type: 'content',
                  value: [{ type: 'media', data: 'base64imagedata', mediaType: 'image/jpeg' }],
                },
              },
            },
          },
        ],
      };

      list.add(continuationMessage, 'input');

      // llmPrompt should surface the transformed multimodal output, not the raw json
      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      expect(toolRole).toBeDefined();
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output).toEqual({
        type: 'content',
        value: [{ type: 'media', data: 'base64imagedata', mediaType: 'image/jpeg' }],
      });

      // Raw result should still be preserved in the stored messages
      const dbMessages = list.get.all.db();
      const toolDbMsg = dbMessages.find(m => m.content.parts?.some((p: any) => p.type === 'tool-invocation'));
      const toolPart = toolDbMsg?.content.parts?.find((p: any) => p.type === 'tool-invocation') as any;
      expect(toolPart.toolInvocation.result).toEqual({ ok: true, _b64: 'base64imagedata' });
      expect(toolPart.providerMetadata?.mastra?.modelOutput).toEqual({
        type: 'content',
        value: [{ type: 'media', data: 'base64imagedata', mediaType: 'image/jpeg' }],
      });
    });

    it('translates tool-result media to image-data for v6 (spec v3) models', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Take a screenshot', 'input');

      const continuationMessage: AIV5ModelMessage = {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-v6-1',
            toolName: 'screenshotTool',
            input: { url: 'https://example.com' },
          },
          {
            type: 'tool-result',
            toolCallId: 'call-v6-1',
            toolName: 'screenshotTool',
            output: { type: 'json', value: { ok: true } },
            providerOptions: {
              mastra: {
                modelOutput: {
                  type: 'content',
                  value: [{ type: 'media', data: 'base64imagedata', mediaType: 'image/jpeg' }],
                },
              },
            },
          },
        ],
      };

      list.add(continuationMessage, 'input');

      // v6 (spec 'v3') providers only accept image-data/file-data, not media.
      const prompt = await list.get.all.aiV6.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output).toEqual({
        type: 'content',
        value: [{ type: 'image-data', data: 'base64imagedata', mediaType: 'image/jpeg' }],
      });
    });

    it('translates non-image tool-result media to file-data for v6 (spec v3) models', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Fetch a document', 'input');

      const continuationMessage: AIV5ModelMessage = {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-v6-2',
            toolName: 'docTool',
            input: {},
          },
          {
            type: 'tool-result',
            toolCallId: 'call-v6-2',
            toolName: 'docTool',
            output: { type: 'json', value: { ok: true } },
            providerOptions: {
              mastra: {
                modelOutput: {
                  type: 'content',
                  value: [{ type: 'media', data: 'base64pdfdata', mediaType: 'application/pdf' }],
                },
              },
            },
          },
        ],
      };

      list.add(continuationMessage, 'input');

      const prompt = await list.get.all.aiV6.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output).toEqual({
        type: 'content',
        value: [{ type: 'file-data', data: 'base64pdfdata', mediaType: 'application/pdf' }],
      });
    });

    it('translates image tool-result media to file content for v7 (spec v4) models', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Take a screenshot', 'input');

      const continuationMessage: AIV5ModelMessage = {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-v7-1',
            toolName: 'screenshotTool',
            input: { url: 'https://example.com' },
          },
          {
            type: 'tool-result',
            toolCallId: 'call-v7-1',
            toolName: 'screenshotTool',
            output: { type: 'json', value: { ok: true } },
            providerOptions: {
              mastra: {
                modelOutput: {
                  type: 'content',
                  value: [{ type: 'media', data: 'base64imagedata', mediaType: 'image/png' }],
                },
              },
            },
          },
        ],
      };

      list.add(continuationMessage, 'input');

      const prompt = await list.get.all.aiV7.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output).toEqual({
        type: 'content',
        value: [{ type: 'file', data: { type: 'data', data: 'base64imagedata' }, mediaType: 'image/png' }],
      });
    });

    it('translates non-image tool-result media to file content for v7 (spec v4) models', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Fetch a document', 'input');

      const continuationMessage: AIV5ModelMessage = {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-v7-2',
            toolName: 'docTool',
            input: {},
          },
          {
            type: 'tool-result',
            toolCallId: 'call-v7-2',
            toolName: 'docTool',
            output: { type: 'json', value: { ok: true } },
            providerOptions: {
              mastra: {
                modelOutput: {
                  type: 'content',
                  value: [{ type: 'media', data: 'base64pdfdata', mediaType: 'application/pdf' }],
                },
              },
            },
          },
        ],
      };

      list.add(continuationMessage, 'input');

      const prompt = await list.get.all.aiV7.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output).toEqual({
        type: 'content',
        value: [{ type: 'file', data: { type: 'data', data: 'base64pdfdata' }, mediaType: 'application/pdf' }],
      });
    });

    it('should convert MCP content-array tool results to multimodal model output without providerMetadata duplication', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Take a screenshot', 'input');

      const toolResultMessage: MastraDBMessage = {
        id: 'msg-mcp-image-tool',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-mcp-image',
                toolName: 'screenshot',
                state: 'result',
                args: {},
                result: {
                  content: [
                    { type: 'text', text: 'Screenshot captured' },
                    { type: 'image', data: 'base64data', mimeType: 'image/png' },
                    { type: 'audio', mimeType: 'audio/wav' },
                    { type: 'resource', resource: { uri: 'file:///tmp/output.txt', text: 'details' } },
                  ],
                },
              },
            },
          ],
        },
      };

      list.add(toolResultMessage, 'response');

      const dbMessages = list.get.all.db();
      const toolDbMsg = dbMessages.find(m => m.id === 'msg-mcp-image-tool');
      const toolPart = toolDbMsg?.content.parts?.[0] as any;
      expect(toolPart.providerMetadata?.mastra?.modelOutput).toBeUndefined();
      expect(toolPart.toolInvocation.result.content[1].data).toBe('base64data');

      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output).toEqual({
        type: 'content',
        value: [
          { type: 'text', text: 'Screenshot captured' },
          { type: 'media', data: 'base64data', mediaType: 'image/png' },
          { type: 'text', text: JSON.stringify({ type: 'audio', mimeType: 'audio/wav' }) },
          {
            type: 'text',
            text: JSON.stringify({ type: 'resource', resource: { uri: 'file:///tmp/output.txt', text: 'details' } }),
          },
        ],
      });
    });

    it('should preserve explicit modelOutput without inspecting circular MCP-style raw content', async () => {
      const circularContentPart: Record<string, unknown> = { type: 'resource' };
      circularContentPart.self = circularContentPart;
      const list = new MessageList({ threadId, resourceId });

      list.add('Summarize tool output', 'input');
      list.add(
        {
          id: 'msg-explicit-model-output-mcp-shape',
          role: 'assistant',
          createdAt: new Date(),
          threadId,
          resourceId,
          content: {
            format: 2,
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: {
                  toolCallId: 'call-explicit-model-output-mcp-shape',
                  toolName: 'customTool',
                  state: 'result',
                  args: {},
                  result: {
                    content: [circularContentPart, { type: 'image', data: 'raw-base64', mimeType: 'image/png' }],
                  },
                },
                providerMetadata: {
                  mastra: {
                    modelOutput: { type: 'text', value: 'Explicit summary wins' },
                  },
                },
              },
            ],
          },
        },
        'response',
      );

      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output).toEqual({ type: 'text', value: 'Explicit summary wins' });
    });

    it('should leave malformed MCP multimodal content as a regular tool result', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Take a screenshot', 'input');
      list.add(
        {
          id: 'msg-mcp-invalid-image-tool',
          role: 'assistant',
          createdAt: new Date(),
          threadId,
          resourceId,
          content: {
            format: 2,
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: {
                  toolCallId: 'call-mcp-invalid-image',
                  toolName: 'screenshot',
                  state: 'result',
                  args: {},
                  result: { content: [{ type: 'image', mimeType: 'image/png' }] },
                },
              },
            ],
          },
        },
        'response',
      );

      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');
      expect(toolResultPart.output).toEqual({
        type: 'json',
        value: { content: [{ type: 'image', mimeType: 'image/png' }] },
      });
    });

    it('should apply payload transforms to UI and drained transcript without mutating model messages', () => {
      const list = new MessageList({ threadId, resourceId });

      const toolResultMessage: MastraDBMessage = {
        id: 'msg-transformed-tool',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-transformed',
                toolName: 'lookupCustomer',
                state: 'result',
                args: { customerId: 'cus_123', internalPath: '/private/customer.json' },
                result: { displayName: 'Acme', apiKey: 'secret-value' },
              },
              providerMetadata: {
                mastra: {
                  toolPayloadTransform: {
                    display: {
                      'input-available': { transformed: { customerId: 'cus_123' } },
                      'output-available': { transformed: { displayName: 'Acme' } },
                    },
                    transcript: {
                      'input-available': { transformed: { customerId: 'cus_123' } },
                      'output-available': { transformed: { displayName: 'Acme' } },
                    },
                  },
                },
              },
            },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-transformed-error',
                toolName: 'lookupCustomer',
                state: 'output-error',
                args: { customerId: 'cus_123', internalPath: '/private/customer.json' },
                errorText: 'stack with /private/customer.json',
              },
              providerMetadata: {
                mastra: {
                  toolPayloadTransform: {
                    display: {
                      'input-available': { transformed: { customerId: 'cus_123' } },
                      error: { transformed: { message: 'Tool failed' } },
                    },
                    transcript: {
                      'input-available': { transformed: { customerId: 'cus_123' } },
                      error: { transformed: { message: 'Tool failed' } },
                    },
                  },
                },
              },
            },
          ],
        },
      };

      list.add(toolResultMessage, 'response');

      const modelToolMessage = list.get.all.aiV5.model().find(message => message.role === 'tool');
      const modelToolResult = (modelToolMessage as any).content.find((part: any) => part.type === 'tool-result');
      expect(modelToolResult.output).toEqual({
        type: 'json',
        value: { displayName: 'Acme', apiKey: 'secret-value' },
      });

      const uiToolParts = list.get.all.aiV5.ui()[0]!.parts.filter(part => 'toolCallId' in part) as any[];
      const uiToolPart = uiToolParts.find(part => part.toolCallId === 'call-transformed') as any;
      expect(uiToolPart.input).toEqual({ customerId: 'cus_123' });
      expect(uiToolPart.output).toEqual({ displayName: 'Acme' });
      const uiErrorToolPart = uiToolParts.find(part => part.toolCallId === 'call-transformed-error') as any;
      expect(uiErrorToolPart.input).toEqual({ customerId: 'cus_123' });
      expect(uiErrorToolPart.errorText).toEqual({ message: 'Tool failed' });

      const drainedParts = list.drainUnsavedMessages()[0]!.content.parts!;
      const drainedToolPart = drainedParts.find(
        part => part.type === 'tool-invocation' && part.toolInvocation?.toolCallId === 'call-transformed',
      ) as any;
      expect(drainedToolPart.toolInvocation.args).toEqual({ customerId: 'cus_123' });
      expect(drainedToolPart.toolInvocation.result).toEqual({ displayName: 'Acme' });
      const drainedErrorToolPart = drainedParts.find(
        part => part.type === 'tool-invocation' && part.toolInvocation?.toolCallId === 'call-transformed-error',
      ) as any;
      expect(drainedErrorToolPart.toolInvocation.args).toEqual({ customerId: 'cus_123' });
      expect(drainedErrorToolPart.toolInvocation.errorText).toEqual({ message: 'Tool failed' });

      const rawParts = list.get.all.db()[0]!.content.parts!;
      const rawToolPart = rawParts.find(
        part => part.type === 'tool-invocation' && part.toolInvocation?.toolCallId === 'call-transformed',
      ) as any;
      expect(rawToolPart.toolInvocation.args).toEqual({
        customerId: 'cus_123',
        internalPath: '/private/customer.json',
      });
      expect(rawToolPart.toolInvocation.result).toEqual({ displayName: 'Acme', apiKey: 'secret-value' });
      const rawErrorToolPart = rawParts.find(
        part => part.type === 'tool-invocation' && part.toolInvocation?.toolCallId === 'call-transformed-error',
      ) as any;
      expect(rawErrorToolPart.toolInvocation.args).toEqual({
        customerId: 'cus_123',
        internalPath: '/private/customer.json',
      });
      expect(rawErrorToolPart.toolInvocation.errorText).toBe('stack with /private/customer.json');
    });

    it('should preserve explicit null payload transforms in UI and drained transcript', () => {
      const list = new MessageList({ threadId, resourceId });

      const toolResultMessage: MastraDBMessage = {
        id: 'msg-null-transformed-tool',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-null-transformed',
                toolName: 'lookupCustomer',
                state: 'result',
                args: { customerId: 'cus_123', internalPath: '/private/customer.json' },
                result: { displayName: 'Acme', apiKey: 'secret-value' },
              },
              providerMetadata: {
                mastra: {
                  toolPayloadTransform: {
                    display: {
                      'input-available': { transformed: null },
                      'output-available': { transformed: null },
                    },
                    transcript: {
                      'input-available': { transformed: null },
                      'output-available': { transformed: null },
                    },
                  },
                },
              },
            },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-null-transformed-error',
                toolName: 'lookupCustomer',
                state: 'output-error',
                args: { customerId: 'cus_123', internalPath: '/private/customer.json' },
                errorText: 'stack with /private/customer.json',
              },
              providerMetadata: {
                mastra: {
                  toolPayloadTransform: {
                    display: {
                      'input-available': { transformed: null },
                      error: { transformed: null },
                    },
                    transcript: {
                      'input-available': { transformed: null },
                      error: { transformed: null },
                    },
                  },
                },
              },
            },
            {
              type: 'data-tool-call-approval',
              data: {
                args: { customerId: 'cus_123', internalPath: '/private/customer.json' },
                metadata: {
                  mastra: {
                    toolPayloadTransform: {
                      transcript: {
                        approval: { transformed: null },
                      },
                    },
                  },
                },
              },
            },
          ],
        },
      };

      list.add(toolResultMessage, 'response');

      const uiToolParts = list.get.all.aiV5.ui()[0]!.parts.filter(part => 'toolCallId' in part) as any[];
      const uiToolPart = uiToolParts.find(part => part.toolCallId === 'call-null-transformed') as any;
      expect(uiToolPart.input).toBeNull();
      expect(uiToolPart.output).toBeNull();
      const uiErrorToolPart = uiToolParts.find(part => part.toolCallId === 'call-null-transformed-error') as any;
      expect(uiErrorToolPart.input).toBeNull();
      expect(uiErrorToolPart.errorText).toBeNull();

      const drainedParts = list.drainUnsavedMessages()[0]!.content.parts!;
      const drainedToolPart = drainedParts.find(
        part => part.type === 'tool-invocation' && part.toolInvocation?.toolCallId === 'call-null-transformed',
      ) as any;
      expect(drainedToolPart.toolInvocation.args).toBeNull();
      expect(drainedToolPart.toolInvocation.result).toBeNull();
      const drainedErrorToolPart = drainedParts.find(
        part => part.type === 'tool-invocation' && part.toolInvocation?.toolCallId === 'call-null-transformed-error',
      ) as any;
      expect(drainedErrorToolPart.toolInvocation.args).toBeNull();
      expect(drainedErrorToolPart.toolInvocation.errorText).toBeNull();

      const drainedApprovalPart = drainedParts.find(part => part.type === 'data-tool-call-approval') as any;
      expect(drainedApprovalPart.data.args).toBeNull();
    });

    it('should preserve modelOutput metadata across db to model to db conversion', () => {
      const list = new MessageList({ threadId, resourceId });
      const toolResultMessage: MastraDBMessage = {
        id: 'msg-tool-roundtrip',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-roundtrip',
                toolName: 'fetchData',
                state: 'result',
                args: { url: 'https://example.com' },
                result: { status: 200, body: 'lots of data here' },
              },
              providerMetadata: {
                mastra: {
                  modelOutput: { type: 'text', value: 'Data fetched successfully' },
                },
              },
            },
          ],
        },
      };

      list.add(toolResultMessage, 'response');

      const modelMessages = list.get.all.aiV5.model();
      const toolModelMessage = modelMessages.find(message => message.role === 'tool') as any;
      const toolModelPart = toolModelMessage.content.find((part: any) => part.type === 'tool-result');
      expect(toolModelPart.output).toEqual({
        type: 'json',
        value: { status: 200, body: 'lots of data here' },
      });
      expect(toolModelPart.providerOptions?.mastra?.modelOutput).toEqual({
        type: 'text',
        value: 'Data fetched successfully',
      });

      const roundTrippedDbMessage = AIV5Adapter.fromModelMessage(toolModelMessage);
      const roundTrippedToolPart = roundTrippedDbMessage.content.parts?.find(
        (part: any) => part.type === 'tool-invocation',
      ) as any;
      expect(roundTrippedToolPart.toolInvocation.result).toEqual({ status: 200, body: 'lots of data here' });
      expect(roundTrippedToolPart.providerMetadata?.mastra?.modelOutput).toEqual({
        type: 'text',
        value: 'Data fetched successfully',
      });
    });

    it('should only override output for tool results that have stored modelOutput', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Do things', 'input');

      const multiToolMessage: MastraDBMessage = {
        id: 'msg-multi',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-a',
                toolName: 'toolA',
                state: 'result',
                args: {},
                result: { raw: 'a-data' },
              },
              providerMetadata: {
                mastra: {
                  modelOutput: { type: 'text', value: 'A transformed' },
                },
              },
            },
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-b',
                toolName: 'toolB',
                state: 'result',
                args: {},
                result: { raw: 'b-data' },
              },
              // No modelOutput — should get default json conversion
            },
          ],
        },
      };

      list.add(multiToolMessage, 'response');

      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolRoles = prompt.filter(m => m.role === 'tool');

      const allToolResults = toolRoles.flatMap((m: any) => m.content.filter((p: any) => p.type === 'tool-result'));

      const resultA = allToolResults.find((p: any) => p.toolName === 'toolA');
      const resultB = allToolResults.find((p: any) => p.toolName === 'toolB');

      // toolA has stored modelOutput — should use it
      expect(resultA.output.type).toBe('text');
      expect(resultA.output.value).toBe('A transformed');

      // toolB has no stored modelOutput — should get default json conversion
      expect(resultB.output.type).toBe('json');
      expect(resultB.output.value).toEqual({ raw: 'b-data' });
    });

    it('should fall back to default conversion when no modelOutput is stored', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Ask something', 'input');

      // No providerMetadata / no modelOutput
      const toolResultMessage: MastraDBMessage = {
        id: 'msg-no-model-output',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-fallback',
                toolName: 'search',
                state: 'result',
                args: { q: 'test' },
                result: { results: ['a', 'b', 'c'] },
              },
            },
          ],
        },
      };

      list.add(toolResultMessage, 'response');

      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolRole = prompt.find(m => m.role === 'tool');
      const toolResultPart = (toolRole as any).content.find((p: any) => p.type === 'tool-result');

      // Default AI SDK conversion — json wrapping
      expect(toolResultPart.output.type).toBe('json');
      expect(toolResultPart.output.value).toEqual({ results: ['a', 'b', 'c'] });
    });

    it('should fall back to the raw result when a stored modelOutput is nullish', async () => {
      const list = new MessageList({ threadId, resourceId });

      list.add('Read the file', 'input');

      // Durable runs used to persist `mastra.modelOutput: undefined` whenever a tool's
      // toModelOutput opted out of mapping. Keying off presence blanked out `output`,
      // and providers throw on a tool-result without one.
      const toolResultMessage: MastraDBMessage = {
        id: 'msg-nullish-model-output',
        role: 'assistant',
        createdAt: new Date(),
        threadId,
        resourceId,
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-undefined',
                toolName: 'read_file',
                state: 'result',
                args: { path: 'data.txt' },
                result: { contents: 'the answer is 42' },
              },
              providerMetadata: {
                mastra: { modelOutput: undefined } as any,
              },
            },
            {
              // Same thing after a JSON round-trip through storage, where `undefined`
              // may have been normalized to `null`.
              type: 'tool-invocation',
              toolInvocation: {
                toolCallId: 'call-null',
                toolName: 'read_file_2',
                state: 'result',
                args: { path: 'other.txt' },
                result: { contents: 'still 42' },
              },
              providerMetadata: {
                mastra: { modelOutput: null } as any,
              },
            },
          ],
        },
      };

      list.add(toolResultMessage, 'response');

      const prompt = await list.get.all.aiV5.llmPrompt();
      const toolResults = prompt
        .filter(m => m.role === 'tool')
        .flatMap((m: any) => m.content.filter((p: any) => p.type === 'tool-result'));

      const undefinedCase = toolResults.find((p: any) => p.toolCallId === 'call-undefined');
      expect(undefinedCase.output).toBeDefined();
      expect(undefinedCase.output.type).toBe('json');
      expect(undefinedCase.output.value).toEqual({ contents: 'the answer is 42' });

      const nullCase = toolResults.find((p: any) => p.toolCallId === 'call-null');
      expect(nullCase.output).toBeDefined();
      expect(nullCase.output.type).toBe('json');
      expect(nullCase.output.value).toEqual({ contents: 'still 42' });
    });
  });
});
