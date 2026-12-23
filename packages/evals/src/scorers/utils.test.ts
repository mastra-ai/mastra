import type { MastraDBMessage } from '@mastra/core/agent';
import { createScorer, extractTrajectoryFromTrace } from '@mastra/core/evals';
import type {
  Trajectory,
  ScorerRunOutputForAgent,
  ScorerRunInputForAgent,
  TrajectoryStepType,
  ToolCallStep,
  ExpectedStep,
} from '@mastra/core/evals';
import { describe, it, expect } from 'vitest';
import {
  getTextContentFromMastraDBMessage,
  getUserMessageFromRunInput,
  getConversationHistoryFromRunInput,
  getCombinedSystemPrompt,
  getAssistantMessageFromRunOutput,
  getReasoningFromRunOutput,
  isScorerRunOutputForAgent,
  createTestMessage,
  createToolInvocation,
  extractToolCalls,
  extractToolResults,
  extractTrajectory,
  compareTrajectories,
  checkTrajectoryEfficiency,
  checkTrajectoryBlacklist,
  analyzeToolFailures,
  toToolLevelSteps,
} from './utils';

describe('Scorer Utils', () => {
  describe('getTextContentFromMastraDBMessage', () => {
    it('should extract text content from content.content string', () => {
      const message = createTestMessage({
        content: 'Hello world',
        role: 'assistant',
      });
      const result = getTextContentFromMastraDBMessage(message);
      expect(result).toBe('Hello world');
    });

    it('should extract text content from parts array', () => {
      const message: MastraDBMessage = {
        id: 'test-1',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [{ type: 'text', text: 'Hello from parts' }],
        },
      };
      const result = getTextContentFromMastraDBMessage(message);
      expect(result).toBe('Hello from parts');
    });
  });

  describe('getAssistantMessageFromRunOutput', () => {
    it('should extract assistant text content from output', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({ content: 'User message', role: 'user' }),
        createTestMessage({ content: 'Assistant response', role: 'assistant' }),
      ];
      const result = getAssistantMessageFromRunOutput(output);
      expect(result).toBe('Assistant response');
    });

    it('should extract the final assistant response from multi-step output', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({ content: 'Intermediate assistant response', role: 'assistant' }),
        createTestMessage({ content: 'Final assistant response', role: 'assistant' }),
      ];

      expect(getAssistantMessageFromRunOutput(output)).toBe('Final assistant response');
    });

    it('should extract the final assistant response from multi-step model messages', () => {
      const output = [
        { role: 'user', content: 'Question' },
        { role: 'assistant', content: [{ type: 'text', text: 'Intermediate response' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Final response' }] },
      ];

      expect(getAssistantMessageFromRunOutput(output)).toBe('Final response');
    });

    it('should fall back to the last text-bearing assistant message', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({ content: 'Assistant response', role: 'assistant' }),
        {
          id: 'assistant-no-text',
          role: 'assistant',
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'step-start' }] },
        } as MastraDBMessage,
      ];

      expect(getAssistantMessageFromRunOutput(output)).toBe('Assistant response');
    });

    it('should return undefined when no assistant message is present', () => {
      const output: ScorerRunOutputForAgent = [createTestMessage({ content: 'User message', role: 'user' })];

      expect(getAssistantMessageFromRunOutput(output)).toBeUndefined();
    });

    it('should extract assistant text from workflow-style output', () => {
      expect(getAssistantMessageFromRunOutput({ text: 'Workflow response' })).toBe('Workflow response');
      expect(getAssistantMessageFromRunOutput({ content: 'Task response' })).toBe('Task response');
      expect(getAssistantMessageFromRunOutput('String response')).toBe('String response');
    });

    it('should not extract non-assistant role text from single message output', () => {
      expect(getAssistantMessageFromRunOutput({ role: 'user', text: 'User text' })).toBeUndefined();
      expect(getAssistantMessageFromRunOutput({ role: 'user', content: 'User content' })).toBeUndefined();
    });

    it('should extract assistant text from nested content output', () => {
      expect(
        getAssistantMessageFromRunOutput({
          content: { parts: [{ type: 'text', text: 'Nested task response' }] },
        }),
      ).toBe('Nested task response');

      expect(
        getAssistantMessageFromRunOutput({
          content: { content: { parts: [{ type: 'text', text: 'Nested message response' }] } },
        }),
      ).toBe('Nested message response');
    });

    it('should extract assistant text from model messages', () => {
      const output = [
        { role: 'user', content: 'Question' },
        { role: 'assistant', content: [{ type: 'text', text: 'Model response' }] },
      ];

      expect(getAssistantMessageFromRunOutput(output)).toBe('Model response');
    });
  });

  describe('isScorerRunOutputForAgent', () => {
    it('should only match arrays of message-like objects', () => {
      expect(isScorerRunOutputForAgent([createTestMessage({ role: 'assistant', content: 'Assistant response' })])).toBe(
        true,
      );
      expect(isScorerRunOutputForAgent(['Assistant response'])).toBe(false);
      expect(isScorerRunOutputForAgent([{ role: 'assistant', content: 'Assistant response' }])).toBe(false);
      expect(isScorerRunOutputForAgent({ text: 'Workflow response' })).toBe(false);
    });
  });

  describe('getUserMessageFromRunInput', () => {
    it('should extract user text content from agent input', () => {
      const input: ScorerRunInputForAgent = {
        inputMessages: [
          createTestMessage({ content: 'User question', role: 'user' }),
          createTestMessage({ content: 'Assistant response', role: 'assistant' }),
        ],
        rememberedMessages: [],
        systemMessages: [],
        taggedSystemMessages: {},
      };

      const result = getUserMessageFromRunInput(input);
      expect(result).toBe('User question');
    });

    it('should extract user text from message parts when the content string is absent', () => {
      const input: ScorerRunInputForAgent = {
        inputMessages: [
          {
            id: 'user-msg-1',
            role: 'user',
            createdAt: new Date(),
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'What is the capital of France?' }],
            },
          },
          {
            id: 'assistant-msg-1',
            role: 'assistant',
            createdAt: new Date(),
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'Paris.' }],
            },
          },
        ],
        rememberedMessages: [],
        systemMessages: [],
        taggedSystemMessages: {},
      };

      const result = getUserMessageFromRunInput(input);
      expect(result).toBe('What is the capital of France?');
    });

    it('should fall back to parts when the content string is empty', () => {
      const input: ScorerRunInputForAgent = {
        inputMessages: [
          {
            id: 'user-msg-empty-content',
            role: 'user',
            createdAt: new Date(),
            content: {
              format: 2,
              content: '',
              parts: [{ type: 'text', text: 'What is the capital of France?' }],
            },
          },
        ],
        rememberedMessages: [],
        systemMessages: [],
        taggedSystemMessages: {},
      };

      expect(getUserMessageFromRunInput(input)).toBe('What is the capital of France?');
    });

    it('should extract user text from a signal-role message (subscription / sendMessage path)', () => {
      // Messages sent through agent.subscribeToThread + agent.sendMessage are persisted
      // with role 'signal' and carry their user role on type / metadata.signal, with the
      // text living only in content.parts (no flat content.content).
      const input: ScorerRunInputForAgent = {
        inputMessages: [
          {
            id: 'signal-msg-1',
            role: 'signal',
            type: 'user',
            createdAt: new Date(),
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'What is the capital of France?' }],
              metadata: {
                signal: { id: 'signal-msg-1', type: 'user', tagName: 'user' },
              },
            },
          },
        ] as unknown as ScorerRunInputForAgent['inputMessages'],
        rememberedMessages: [],
        systemMessages: [],
        taggedSystemMessages: {},
      };

      expect(getUserMessageFromRunInput(input)).toBe('What is the capital of France?');
    });

    it('should not treat a non-user signal message as the user message', () => {
      const input: ScorerRunInputForAgent = {
        inputMessages: [
          {
            id: 'signal-reminder-1',
            role: 'signal',
            type: 'system-reminder',
            createdAt: new Date(),
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'A reminder, not a user message' }],
              metadata: {
                signal: { id: 'signal-reminder-1', type: 'system-reminder', tagName: 'system-reminder' },
              },
            },
          },
        ] as unknown as ScorerRunInputForAgent['inputMessages'],
        rememberedMessages: [],
        systemMessages: [],
        taggedSystemMessages: {},
      };

      expect(getUserMessageFromRunInput(input)).toBeUndefined();
    });

    it('should extract user text from workflow-style input', () => {
      expect(getUserMessageFromRunInput({ prompt: 'Workflow question' })).toBe('Workflow question');
      expect(getUserMessageFromRunInput('String question')).toBe('String question');
    });

    it('should extract user text from common non-agent input fields', () => {
      expect(getUserMessageFromRunInput({ text: 'Text question' })).toBe('Text question');
      expect(getUserMessageFromRunInput({ content: 'Content question' })).toBe('Content question');
      expect(getUserMessageFromRunInput({ input: { text: 'Input question' } })).toBe('Input question');
      expect(getUserMessageFromRunInput({ user: { body: 'User question' } })).toBe('User question');
    });

    it('should extract user text from model messages', () => {
      const input = {
        messages: [
          { role: 'system', content: 'System prompt' },
          { role: 'user', content: [{ type: 'text', text: 'Model question' }] },
        ],
      };

      expect(getUserMessageFromRunInput(input)).toBe('Model question');
    });

    it('should extract user text from message text and body fields', () => {
      expect(getUserMessageFromRunInput({ messages: [{ role: 'user', text: 'Text message question' }] })).toBe(
        'Text message question',
      );
      expect(getUserMessageFromRunInput({ inputMessages: [{ role: 'user', body: 'Body message question' }] })).toBe(
        'Body message question',
      );
    });
  });

  describe('getConversationHistoryFromRunInput', () => {
    const agentInput = (rememberedMessages: MastraDBMessage[]) => ({
      inputMessages: [createTestMessage({ content: 'A', role: 'user', id: 'current' })],
      rememberedMessages,
      systemMessages: [],
      taggedSystemMessages: {},
    });

    it('should render remembered messages as a role prefixed transcript in order', () => {
      const history = getConversationHistoryFromRunInput(
        agentInput([
          createTestMessage({ content: 'Which option should I pick?', role: 'user', id: 'r1' }),
          createTestMessage({ content: 'Option A or Option B?', role: 'assistant', id: 'r2' }),
        ]),
      );

      expect(history).toBe('user: Which option should I pick?\nassistant: Option A or Option B?');
    });

    it('should keep only the most recent messages when maxMessages is set', () => {
      const history = getConversationHistoryFromRunInput(
        agentInput([
          createTestMessage({ content: 'oldest', role: 'user', id: 'r1' }),
          createTestMessage({ content: 'middle', role: 'assistant', id: 'r2' }),
          createTestMessage({ content: 'newest', role: 'user', id: 'r3' }),
        ]),
        { maxMessages: 2 },
      );

      expect(history).toBe('assistant: middle\nuser: newest');
    });

    it('should return undefined when there is no usable history', () => {
      expect(getConversationHistoryFromRunInput(agentInput([]))).toBeUndefined();
      expect(
        getConversationHistoryFromRunInput(agentInput([createTestMessage({ content: '', role: 'user', id: 'r1' })])),
      ).toBeUndefined();
      expect(
        getConversationHistoryFromRunInput(agentInput([createTestMessage({ content: 'hi', role: 'user', id: 'r1' })]), {
          maxMessages: 0,
        }),
      ).toBeUndefined();
    });

    it('should return undefined for non-agent run input shapes', () => {
      expect(getConversationHistoryFromRunInput('just a string')).toBeUndefined();
      expect(getConversationHistoryFromRunInput({ prompt: 'no history here' })).toBeUndefined();
      expect(getConversationHistoryFromRunInput({ inputMessages: [{ role: 'user', content: 'hi' }] })).toBeUndefined();
      expect(getConversationHistoryFromRunInput(undefined)).toBeUndefined();
    });
  });

  describe('getCombinedSystemPrompt', () => {
    it('should include system messages from non-agent message arrays', () => {
      expect(
        getCombinedSystemPrompt({
          messages: [
            { role: 'system', content: 'System message' },
            { role: 'user', content: 'User question' },
          ],
          inputMessages: [{ role: 'system', text: 'Input system message' }],
        }),
      ).toBe('Input system message\n\nSystem message');
    });
  });

  describe('Reasoning text extraction', () => {
    it('should extract reasoning from content.reasoning field', () => {
      const messageWithReasoning: MastraDBMessage = {
        id: 'test-reasoning-1',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [{ type: 'text', text: 'The answer is 42.' }],
          content: 'The answer is 42.',
          reasoning: 'Let me think about this step by step...', // reasoning string field
        },
      };

      const output: ScorerRunOutputForAgent = [messageWithReasoning];

      const reasoning = getReasoningFromRunOutput(output);

      expect(reasoning).toBe('Let me think about this step by step...');
    });

    it('should extract reasoning from parts with type "reasoning"', () => {
      // This is how reasoning is stored when using models like deepseek-reasoner
      // The reasoning is in content.parts as { type: 'reasoning', details: [{ type: 'text', text: '...' }] }
      const messageWithReasoningParts: MastraDBMessage = {
        id: 'test-reasoning-2',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [
            {
              type: 'reasoning',
              reasoning: '', // This is often blank, the actual text is in details
              details: [{ type: 'text', text: 'First, I need to consider the problem carefully...' }],
            } as any,
            { type: 'text', text: 'The final answer is 42.' },
          ],
          content: 'The final answer is 42.',
        },
      };

      const output: ScorerRunOutputForAgent = [messageWithReasoningParts];

      const reasoning = getReasoningFromRunOutput(output);

      expect(reasoning).toBe('First, I need to consider the problem carefully...');
    });

    it('should return undefined when no reasoning is present', () => {
      const messageWithoutReasoning: MastraDBMessage = {
        id: 'test-no-reasoning',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [{ type: 'text', text: 'Just a regular response.' }],
          content: 'Just a regular response.',
        },
      };

      const output: ScorerRunOutputForAgent = [messageWithoutReasoning];

      const reasoning = getReasoningFromRunOutput(output);

      expect(reasoning).toBeUndefined();
    });

    it('should handle multiple reasoning parts', () => {
      const messageWithMultipleReasoningParts: MastraDBMessage = {
        id: 'test-multi-reasoning',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [
            {
              type: 'reasoning',
              reasoning: '',
              details: [{ type: 'text', text: 'Step 1: Analyze the question.' }],
            } as any,
            {
              type: 'reasoning',
              reasoning: '',
              details: [{ type: 'text', text: 'Step 2: Consider the options.' }],
            } as any,
            { type: 'text', text: 'The answer is B.' },
          ],
          content: 'The answer is B.',
        },
      };

      const output: ScorerRunOutputForAgent = [messageWithMultipleReasoningParts];

      const reasoning = getReasoningFromRunOutput(output);

      expect(reasoning).toContain('Step 1: Analyze the question.');
      expect(reasoning).toContain('Step 2: Consider the options.');
    });
  });

  /**
   * Integration test: Proves reasoning text is available in scorer preprocess function
   * This directly addresses GitHub Issue #9911
   */
  describe('Reasoning available in scorer preprocess - Issue #9911 Integration Test', () => {
    it('should make reasoning text available in scorer preprocess function', async () => {
      // Create a scorer that extracts reasoning in preprocess
      const reasoningScorer = createScorer({
        id: 'reasoning-test-scorer',
        name: 'Reasoning Test Scorer',
        description: 'Tests that reasoning text is available in preprocess',
        type: 'agent',
      })
        .preprocess(({ run }) => {
          // This is exactly what users want to do - access reasoning in preprocess
          const reasoning = getReasoningFromRunOutput(run.output);
          const response = getAssistantMessageFromRunOutput(run.output);
          return { reasoning, response };
        })
        .generateScore(({ results }) => {
          // Score based on whether reasoning was available
          return results.preprocessStepResult?.reasoning ? 1 : 0;
        });

      // Simulate a run with reasoning model output (like deepseek-reasoner)
      const inputMessages: ScorerRunInputForAgent['inputMessages'] = [
        {
          id: 'user-msg-1',
          role: 'user',
          createdAt: new Date(),
          content: {
            format: 2,
            parts: [{ type: 'text', text: 'What is the capital of France?' }],
            content: 'What is the capital of France?',
          },
        },
      ];

      const outputWithReasoning: ScorerRunOutputForAgent = [
        {
          id: 'assistant-msg-1',
          role: 'assistant',
          createdAt: new Date(),
          content: {
            format: 2,
            parts: [
              {
                type: 'reasoning',
                reasoning: '',
                details: [
                  {
                    type: 'text',
                    text: 'The user is asking about geography. France is a country in Western Europe. Its capital city is Paris, which has been the capital since the 10th century.',
                  },
                ],
              } as any,
              { type: 'text', text: 'The capital of France is Paris.' },
            ],
            content: 'The capital of France is Paris.',
          },
        },
      ];

      // Run the scorer
      const result = await reasoningScorer.run({
        input: {
          inputMessages,
          rememberedMessages: [],
          systemMessages: [],
          taggedSystemMessages: {},
        },
        output: outputWithReasoning,
      });

      // Verify reasoning was extracted in preprocess
      expect(result.preprocessStepResult).toBeDefined();
      expect(result.preprocessStepResult?.reasoning).toBe(
        'The user is asking about geography. France is a country in Western Europe. Its capital city is Paris, which has been the capital since the 10th century.',
      );
      expect(result.preprocessStepResult?.response).toBe('The capital of France is Paris.');

      // Score should be 1 because reasoning was available
      expect(result.score).toBe(1);
    });

    it('should handle run output without reasoning gracefully', async () => {
      const reasoningScorer = createScorer({
        id: 'reasoning-test-scorer-2',
        name: 'Reasoning Test Scorer 2',
        description: 'Tests handling of missing reasoning',
        type: 'agent',
      })
        .preprocess(({ run }) => {
          const reasoning = getReasoningFromRunOutput(run.output);
          const response = getAssistantMessageFromRunOutput(run.output);
          return { reasoning, response };
        })
        .generateScore(({ results }) => {
          return results.preprocessStepResult?.reasoning ? 1 : 0;
        });

      const inputMessages: ScorerRunInputForAgent['inputMessages'] = [
        {
          id: 'user-msg-1',
          role: 'user',
          createdAt: new Date(),
          content: {
            format: 2,
            parts: [{ type: 'text', text: 'Hello' }],
            content: 'Hello',
          },
        },
      ];

      // Output without reasoning (regular model)
      const outputWithoutReasoning: ScorerRunOutputForAgent = [
        {
          id: 'assistant-msg-1',
          role: 'assistant',
          createdAt: new Date(),
          content: {
            format: 2,
            parts: [{ type: 'text', text: 'Hello! How can I help you today?' }],
            content: 'Hello! How can I help you today?',
          },
        },
      ];

      const result = await reasoningScorer.run({
        input: {
          inputMessages,
          rememberedMessages: [],
          systemMessages: [],
          taggedSystemMessages: {},
        },
        output: outputWithoutReasoning,
      });

      // Reasoning should be undefined
      expect(result.preprocessStepResult?.reasoning).toBeUndefined();
      expect(result.preprocessStepResult?.response).toBe('Hello! How can I help you today?');

      // Score should be 0 because no reasoning was available
      expect(result.score).toBe(0);
    });
  });

  describe('extractToolResults', () => {
    it('should extract tool results from output with tool invocations', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Let me check the weather.',
          role: 'assistant',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'weatherTool',
              args: { location: 'London' },
              result: { temperature: 20, condition: 'sunny' },
              state: 'result',
            }),
          ],
        }),
      ];

      const results = extractToolResults(output);

      expect(results).toHaveLength(1);
      expect(results[0]).toEqual({
        toolName: 'weatherTool',
        toolCallId: 'call-1',
        args: { location: 'London' },
        result: { temperature: 20, condition: 'sunny' },
      });
    });

    it('should return empty array for output without tool invocations', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Hello, how can I help?',
          role: 'assistant',
        }),
      ];

      const results = extractToolResults(output);

      expect(results).toHaveLength(0);
    });

    it('should extract multiple tool results from multiple messages', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Checking weather...',
          role: 'assistant',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'weatherTool',
              args: { location: 'London' },
              result: { temperature: 20 },
              state: 'result',
            }),
          ],
        }),
        createTestMessage({
          content: 'Now checking stocks...',
          role: 'assistant',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-2',
              toolName: 'stockTool',
              args: { symbol: 'AAPL' },
              result: { price: 150.5 },
              state: 'result',
            }),
          ],
        }),
      ];

      const results = extractToolResults(output);

      expect(results).toHaveLength(2);
      expect(results[0]?.toolName).toBe('weatherTool');
      expect(results[1]?.toolName).toBe('stockTool');
    });

    it('should only include tool invocations with state "result"', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Processing...',
          role: 'assistant',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'pendingTool',
              args: {},
              result: {},
              state: 'call', // Not a result yet
            }),
            createToolInvocation({
              toolCallId: 'call-2',
              toolName: 'completedTool',
              args: { query: 'test' },
              result: { data: 'success' },
              state: 'result',
            }),
          ],
        }),
      ];

      const results = extractToolResults(output);

      expect(results).toHaveLength(1);
      expect(results[0]?.toolName).toBe('completedTool');
    });

    it('should handle tool invocations with undefined result', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Processing...',
          role: 'assistant',
          toolInvocations: [
            {
              toolCallId: 'call-1',
              toolName: 'noResultTool',
              args: {},
              result: undefined as any,
              state: 'result',
            },
            createToolInvocation({
              toolCallId: 'call-2',
              toolName: 'hasResultTool',
              args: {},
              result: { value: 42 },
              state: 'result',
            }),
          ],
        }),
      ];

      const results = extractToolResults(output);

      expect(results).toHaveLength(1);
      expect(results[0]?.toolName).toBe('hasResultTool');
    });

    it('should extract tool results from V2 content.parts when toolInvocations is absent', () => {
      const output: ScorerRunOutputForAgent = [
        {
          id: 'msg-1',
          role: 'assistant',
          content: {
            format: 2,
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: {
                  state: 'result',
                  toolCallId: 'call-1',
                  toolName: 'weatherTool',
                  args: { city: 'Seoul' },
                  result: { temperature: 22 },
                },
              },
              { type: 'text', text: 'The temperature in Seoul is 22°C.' },
            ],
            content: 'The temperature in Seoul is 22°C.',
          } as any,
          createdAt: new Date(),
        },
      ];

      const results = extractToolResults(output);

      expect(results).toHaveLength(1);
      expect(results[0]).toEqual({
        toolName: 'weatherTool',
        toolCallId: 'call-1',
        args: { city: 'Seoul' },
        result: { temperature: 22 },
      });
    });

    it('should keep calls from both toolInvocations and content.parts when both are present', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Done.',
          role: 'assistant',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'legacy-call',
              toolName: 'legacyTool',
              args: {},
              result: { source: 'legacy' },
              state: 'result',
            }),
          ],
        }),
      ];
      // A distinct call stored only in parts must stay visible. Dropping it is what
      // hid thrown calls when a message carried both forms (issue #23460).
      (output[0]!.content as any).parts.push({
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'parts-call',
          toolName: 'partsTool',
          args: {},
          result: { source: 'parts' },
        },
      });

      const results = extractToolResults(output);

      expect(results).toHaveLength(2);
      // With no shared toolCallId anchoring them, legacy-only calls trail the parts
      // they cannot be ordered against — same as core's `extractTrajectory`.
      expect(results.map(r => r.toolName)).toEqual(['partsTool', 'legacyTool']);
    });

    it('should count a mirrored toolCallId once, taking the parts entry', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Done.',
          role: 'assistant',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'shared-call',
              toolName: 'sharedTool',
              args: {},
              result: { source: 'legacy' },
              state: 'result',
            }),
          ],
        }),
      ];
      (output[0]!.content as any).parts.push({
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'shared-call',
          toolName: 'sharedTool',
          args: {},
          result: { source: 'parts' },
        },
      });

      const results = extractToolResults(output);

      expect(results).toHaveLength(1);
      expect(results[0]?.result).toEqual({ source: 'parts' });
    });

    it('should not produce a result entry for a thrown call', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'That failed.',
          role: 'assistant',
          id: 'msg-1',
          parts: [
            { type: 'text', text: 'That failed.' },
            {
              type: 'tool-invocation',
              toolInvocation: createToolInvocation({
                toolCallId: 'bad',
                toolName: 'save',
                args: { value: 'x' },
                state: 'output-error',
                errorText: 'Save failed',
              }),
            },
          ],
        }),
      ];

      const results = extractToolResults(output);

      // A thrown call carries errorText, not a result.
      expect(results).toHaveLength(0);
    });
  });

  describe('extractToolCalls', () => {
    it('should extract tool calls from legacy toolInvocations', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Checking weather.',
          role: 'assistant',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'weatherTool',
              args: { location: 'Tokyo' },
              result: { temp: 28 },
              state: 'result',
            }),
          ],
        }),
      ];

      const { tools, toolCallInfos } = extractToolCalls(output);

      expect(tools).toEqual(['weatherTool']);
      expect(toolCallInfos).toHaveLength(1);
      expect(toolCallInfos[0]?.toolName).toBe('weatherTool');
      expect(toolCallInfos[0]?.toolCallId).toBe('call-1');
    });

    it('should extract tool calls from V2 content.parts when toolInvocations is absent', () => {
      const output: ScorerRunOutputForAgent = [
        {
          id: 'msg-1',
          role: 'assistant',
          content: {
            format: 2,
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: {
                  state: 'result',
                  toolCallId: 'call-1',
                  toolName: 'weatherTool',
                  args: { city: 'Seoul' },
                  result: { temperature: 22 },
                },
              },
              { type: 'text', text: 'The temperature in Seoul is 22°C.' },
            ],
            content: 'The temperature in Seoul is 22°C.',
          } as any,
          createdAt: new Date(),
        },
      ];

      const { tools, toolCallInfos } = extractToolCalls(output);

      expect(tools).toEqual(['weatherTool']);
      expect(toolCallInfos).toHaveLength(1);
      expect(toolCallInfos[0]?.toolName).toBe('weatherTool');
      expect(toolCallInfos[0]?.toolCallId).toBe('call-1');
    });

    it('should return empty arrays when output has no tool calls', () => {
      const output: ScorerRunOutputForAgent = [createTestMessage({ content: 'Hello!', role: 'assistant' })];

      const { tools, toolCallInfos } = extractToolCalls(output);

      expect(tools).toHaveLength(0);
      expect(toolCallInfos).toHaveLength(0);
    });

    it('should count a natively thrown call (state "output-error") as a real call', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'That failed.',
          role: 'assistant',
          id: 'msg-1',
          parts: [
            { type: 'text', text: 'That failed.' },
            {
              type: 'tool-invocation',
              toolInvocation: createToolInvocation({
                toolCallId: 'bad',
                toolName: 'save',
                args: { value: 'x' },
                state: 'output-error',
                errorText: 'Save failed',
              }),
            },
          ],
        }),
      ];

      const { tools, toolCallInfos } = extractToolCalls(output);

      expect(tools).toEqual(['save']);
      expect(toolCallInfos).toHaveLength(1);
      expect(toolCallInfos[0]?.toolCallId).toBe('bad');
    });

    it('should see both calls when a failed call exists only in parts alongside a legacy array', () => {
      const good = createToolInvocation({
        toolCallId: 'good',
        toolName: 'save',
        args: {},
        result: { saved: true },
        state: 'result',
      });
      const bad = createToolInvocation({
        toolCallId: 'bad',
        toolName: 'save',
        args: {},
        state: 'output-error',
        errorText: 'Save failed',
      });
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Partly done.',
          role: 'assistant',
          id: 'msg-1',
          // The legacy array mirrors only the successful call.
          toolInvocations: [good],
          parts: [
            { type: 'text', text: 'Partly done.' },
            { type: 'tool-invocation', toolInvocation: good },
            { type: 'tool-invocation', toolInvocation: bad },
          ],
        }),
      ];

      const { tools, toolCallInfos } = extractToolCalls(output);

      expect(tools).toEqual(['save', 'save']);
      expect(toolCallInfos.map(i => i.toolCallId)).toEqual(['good', 'bad']);
    });

    it('should retain legacy-only calls that are absent from parts', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Done.',
          role: 'assistant',
          id: 'msg-1',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'legacy-only',
              toolName: 'legacyTool',
              args: {},
              result: { ok: true },
              state: 'result',
            }),
          ],
          parts: [{ type: 'text', text: 'Done.' }],
        }),
      ];

      const { tools } = extractToolCalls(output);

      expect(tools).toEqual(['legacyTool']);
    });

    it('should preserve compatible call order when merging legacy-only and shared calls', () => {
      const a = createToolInvocation({ toolCallId: 'a', toolName: 'toolA', args: {}, result: {}, state: 'result' });
      const b = createToolInvocation({ toolCallId: 'b', toolName: 'toolB', args: {}, result: {}, state: 'result' });
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Done.',
          role: 'assistant',
          id: 'msg-1',
          toolInvocations: [a, b],
          // Parts only know about `b`; `a` must stay ahead of it rather than being appended.
          parts: [
            { type: 'text', text: 'Done.' },
            { type: 'tool-invocation', toolInvocation: b },
          ],
        }),
      ];

      const { tools } = extractToolCalls(output);

      expect(tools).toEqual(['toolA', 'toolB']);
    });

    it('should still exclude partial calls', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Streaming...',
          role: 'assistant',
          id: 'msg-1',
          parts: [
            { type: 'text', text: 'Streaming...' },
            {
              type: 'tool-invocation',
              toolInvocation: createToolInvocation({
                toolCallId: 'partial',
                toolName: 'save',
                args: {},
                state: 'partial-call',
              }),
            },
          ],
        }),
      ];

      const { tools } = extractToolCalls(output);

      expect(tools).toHaveLength(0);
    });
  });

  describe('extractTrajectory', () => {
    it('should extract tool calls with state "result" including input and output', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Working on it.',
          role: 'assistant',
          id: 'msg-1',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'search',
              args: { query: 'hello' },
              result: { results: [] },
              state: 'result',
            }),
            createToolInvocation({
              toolCallId: 'call-2',
              toolName: 'summarize',
              args: { text: 'content' },
              result: { summary: 'short' },
              state: 'result',
            }),
          ],
        }),
      ];

      const trajectory = extractTrajectory(output);

      expect(trajectory.steps).toHaveLength(2);
      expect(trajectory.steps[0]?.name).toBe('search');
      expect(trajectory.steps[0]?.stepType).toBe('tool_call');
      const step0 = trajectory.steps[0] as ToolCallStep;
      expect(step0?.toolArgs).toEqual({ query: 'hello' });
      expect(step0?.toolResult).toEqual({ results: [] });
      expect(step0?.success).toBe(true);
      expect(trajectory.steps[1]?.name).toBe('summarize');
      const step1 = trajectory.steps[1] as ToolCallStep;
      expect(step1?.toolArgs).toEqual({ text: 'content' });
      expect(step1?.toolResult).toEqual({ summary: 'short' });
    });

    it('should extract tool calls with state "call" without output', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Calling tool.',
          role: 'assistant',
          id: 'msg-1',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'search',
              args: { query: 'hello' },
              result: {},
              state: 'call',
            }),
          ],
        }),
      ];

      const trajectory = extractTrajectory(output);

      expect(trajectory.steps).toHaveLength(1);
      expect(trajectory.steps[0]?.name).toBe('search');
      expect(trajectory.steps[0]?.stepType).toBe('tool_call');
      const callStep = trajectory.steps[0] as ToolCallStep;
      expect(callStep.toolArgs).toEqual({ query: 'hello' });
      expect(callStep.toolResult).toBeUndefined();
      expect(callStep.success).toBe(false);
    });

    it('should skip invocations with state "partial-call"', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Partial call.',
          role: 'assistant',
          id: 'msg-1',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'search',
              args: { query: 'hello' },
              result: {},
              state: 'partial-call',
            }),
          ],
        }),
      ];

      const trajectory = extractTrajectory(output);

      expect(trajectory.steps).toHaveLength(0);
    });

    it('should return empty trajectory when no tool calls are present', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'No tools needed.',
          role: 'assistant',
          id: 'msg-1',
        }),
      ];

      const trajectory = extractTrajectory(output);

      expect(trajectory.steps).toHaveLength(0);
    });

    it('should skip messages without toolInvocations and extract from those that have them', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'User question.',
          role: 'user',
          id: 'msg-0',
        }),
        createTestMessage({
          content: 'Let me search.',
          role: 'assistant',
          id: 'msg-1',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'search',
              args: { q: 'test' },
              result: { found: true },
              state: 'result',
            }),
          ],
        }),
        createTestMessage({
          content: 'Here is the answer.',
          role: 'assistant',
          id: 'msg-2',
        }),
      ];

      const trajectory = extractTrajectory(output);

      expect(trajectory.steps).toHaveLength(1);
      expect(trajectory.steps[0]?.name).toBe('search');
    });

    it('should extract across multiple messages preserving order', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'First step.',
          role: 'assistant',
          id: 'msg-1',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'search',
              args: { q: 'a' },
              result: { r: 1 },
              state: 'result',
            }),
          ],
        }),
        createTestMessage({
          content: 'Second step.',
          role: 'assistant',
          id: 'msg-2',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-2',
              toolName: 'format',
              args: { style: 'md' },
              result: { formatted: true },
              state: 'result',
            }),
          ],
        }),
      ];

      const trajectory = extractTrajectory(output);

      expect(trajectory.steps).toHaveLength(2);
      expect(trajectory.steps[0]?.name).toBe('search');
      expect(trajectory.steps[1]?.name).toBe('format');
    });

    it('should produce toolArgs/toolResult as plain objects (Record<string, unknown>)', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Tool result.',
          role: 'assistant',
          id: 'msg-1',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'compute',
              args: { x: 1, y: 2 },
              result: { sum: 3 },
              state: 'result',
            }),
          ],
        }),
      ];

      const trajectory = extractTrajectory(output);
      const step = trajectory.steps[0] as ToolCallStep;

      expect(typeof step.toolArgs).toBe('object');
      expect(step.toolArgs).not.toBeNull();
      expect(Array.isArray(step.toolArgs)).toBe(false);
      expect(typeof step.toolResult).toBe('object');
      expect(step.toolResult).not.toBeNull();
      expect(Array.isArray(step.toolResult)).toBe(false);
    });

    it('should preserve rawOutput for LLM scorers that need text context', () => {
      const output: ScorerRunOutputForAgent = [
        createTestMessage({
          content: 'Here is the result.',
          role: 'assistant',
          id: 'msg-1',
          toolInvocations: [
            createToolInvocation({
              toolCallId: 'call-1',
              toolName: 'search',
              args: { q: 'test' },
              result: { found: true },
              state: 'result',
            }),
          ],
        }),
      ];

      const trajectory = extractTrajectory(output);

      expect(trajectory.rawOutput).toBe(output);
    });
  });

  describe('compareTrajectories', () => {
    const step = (name: string, type = 'tool_call', extra?: Record<string, unknown>) => ({
      stepType: type as TrajectoryStepType,
      name,
      ...extra,
    });

    describe('relaxed mode (default)', () => {
      it('should return score 1 for identical trajectories with complete result shape', () => {
        const a = { steps: [step('search'), step('summarize')] };
        const b = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(a, b);

        expect(result).toEqual({
          score: 1,
          matchedSteps: 2,
          totalExpectedSteps: 2,
          totalActualSteps: 2,
          missingSteps: [],
          extraSteps: [],
          outOfOrderSteps: [],
          repeatedSteps: [],
        });
      });

      it('should return 1 when expected steps are present with extra steps in between', () => {
        const actual = { steps: [step('search'), step('validate'), step('summarize')] };
        const expected = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(actual, expected);

        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(2);
        expect(result.extraSteps).toEqual(['validate']);
      });

      it('should return 0 when trajectories are completely different', () => {
        const actual = { steps: [step('translate')] };
        const expected = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(actual, expected);

        expect(result.score).toBe(0);
        expect(result.missingSteps).toEqual(['search', 'summarize']);
        expect(result.extraSteps).toEqual(['translate']);
      });

      it('should detect out-of-order steps and report the specific step', () => {
        const actual = { steps: [step('summarize'), step('search')] };
        const expected = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(actual, expected);

        // only one of the two can be matched in order; the earlier expected step wins the tie
        expect(result.score).toBe(0.5);
        expect(result.matchedSteps).toBe(1);
        expect(result.outOfOrderSteps).toContain('summarize');
      });

      it('should score one misplaced step the same wherever it moved', () => {
        const names = (list: string[]) => ({ steps: list.map(name => step(name)) });
        const expected = names(['verify', 'find', 'check', 'refund', 'notify']);

        const lastStepFirst = compareTrajectories(names(['notify', 'verify', 'find', 'check', 'refund']), expected);
        const firstStepLast = compareTrajectories(names(['find', 'check', 'refund', 'notify', 'verify']), expected);

        // four of the five expected steps appear in order in both runs
        expect(lastStepFirst.score).toBe(0.8);
        expect(lastStepFirst.missingSteps).toEqual(['notify']);
        expect(lastStepFirst.outOfOrderSteps).toEqual(['notify']);
        expect(firstStepLast.score).toBe(0.8);
        expect(firstStepLast.matchedSteps).toBe(4);
        expect(firstStepLast.missingSteps).toEqual(['verify']);
        expect(firstStepLast.outOfOrderSteps).toEqual(['verify']);
      });

      it('should return 0 when actual is empty but expected is not', () => {
        const result = compareTrajectories({ steps: [] }, { steps: [step('search')] });

        expect(result.score).toBe(0);
        expect(result.missingSteps).toEqual(['search']);
        expect(result.totalActualSteps).toBe(0);
      });

      it('should penalize repeated steps when allowRepeatedSteps is false', () => {
        const actual = { steps: [step('search'), step('search'), step('summarize')] };
        const expected = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(actual, expected, { allowRepeatedSteps: false });

        // 2 matched / 2 expected = 1.0, penalty for 1 repeated step = 0.1, score = 0.9
        expect(result.score).toBe(0.9);
        expect(result.repeatedSteps).toEqual(['search']);
      });

      it('should allow repeated steps by default without penalty', () => {
        const actual = { steps: [step('search'), step('search'), step('summarize')] };
        const expected = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(actual, expected);

        expect(result.score).toBe(1);
        expect(result.repeatedSteps).toEqual(['search']);
      });

      it('should work with different step types (not just tool_call)', () => {
        const actual = {
          steps: [
            step('gpt-4', 'model_generation'),
            step('search', 'tool_call'),
            step('process-data', 'workflow_step'),
          ],
        };
        const expected = {
          steps: [
            step('gpt-4', 'model_generation'),
            step('search', 'tool_call'),
            step('process-data', 'workflow_step'),
          ],
        };

        const result = compareTrajectories(actual, expected);

        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(3);
      });
    });

    describe('empty trajectory edge cases', () => {
      it('should return 1 when both actual and expected are empty', () => {
        const result = compareTrajectories({ steps: [] }, { steps: [] });

        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(0);
        expect(result.totalExpectedSteps).toBe(0);
        expect(result.totalActualSteps).toBe(0);
      });

      it('should return 0 when actual has steps but expected is empty', () => {
        const actual = { steps: [step('search')] };

        const result = compareTrajectories(actual, { steps: [] });

        expect(result.score).toBe(0);
        expect(result.extraSteps).toEqual(['search']);
      });
    });

    describe('strict mode', () => {
      it('should return 1 for exact position match', () => {
        const a = { steps: [step('search'), step('summarize')] };
        const b = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(a, b, { ordering: 'strict' });

        expect(result.score).toBe(1);
      });

      it('should return 0 for reversed order and report out-of-order steps', () => {
        const a = { steps: [step('summarize'), step('search')] };
        const b = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(a, b, { ordering: 'strict' });

        expect(result.score).toBe(0);
        expect(result.outOfOrderSteps).toContain('summarize');
        expect(result.outOfOrderSteps).toContain('search');
      });

      it('should penalize extra steps with calculated penalty', () => {
        const actual = { steps: [step('search'), step('summarize'), step('format')] };
        const expected = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(actual, expected, { ordering: 'strict' });

        // 2 matched / 2 expected = 1.0, extra penalty: (1/2) * 0.5 = 0.25, score = 0.75
        expect(result.score).toBe(0.75);
        expect(result.extraSteps).toEqual(['format']);
      });

      it('should report missing steps when actual is a subset of expected', () => {
        const actual = { steps: [step('search')] };
        const expected = { steps: [step('search'), step('summarize'), step('format')] };

        const result = compareTrajectories(actual, expected, { ordering: 'strict' });

        // Position 0: match. Positions 1,2: actual is undefined -> no match
        expect(result.matchedSteps).toBe(1);
        expect(result.missingSteps).toEqual(['summarize', 'format']);
        // 1/3 = 0.33
        expect(result.score).toBe(0.33);
      });

      it('should penalize repeated steps when not allowed', () => {
        const actual = { steps: [step('search'), step('search'), step('summarize')] };
        const expected = { steps: [step('search'), step('summarize')] };

        const result = compareTrajectories(actual, expected, { ordering: 'strict', allowRepeatedSteps: false });

        expect(result.repeatedSteps).toEqual(['search']);
        // Position 0: match. Position 1: search vs summarize -> no match.
        // 1 matched / 2 expected = 0.5, extra penalty (1/2)*0.5=0.25, repeated penalty 0.1
        // 0.5 - 0.25 - 0.1 = 0.15
        expect(result.score).toBe(0.15);
      });
    });

    describe('step data comparison (auto-detected from expected fields)', () => {
      it('should match steps with same toolArgs', () => {
        const a = { steps: [{ stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'hello' } }] };
        const b = { steps: [{ stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'hello' } }] };

        const result = compareTrajectories(a, b);

        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(1);
      });

      it('should match toolArgs whose keys are in a different order, at any depth', () => {
        const a = {
          steps: [
            { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'hi', filter: { lang: 'en', year: 1 } } },
          ],
        };
        const b = {
          steps: [
            { stepType: 'tool_call' as const, name: 'search', toolArgs: { filter: { year: 1, lang: 'en' }, q: 'hi' } },
          ],
        };

        expect(compareTrajectories(a, b).score).toBe(1);
      });

      it('should match an Error in toolResult whose props are in a different order, and keep boxed numbers apart', () => {
        const step = (toolResult: Record<string, unknown>) => ({
          stepType: 'tool_call' as const,
          name: 'fetch',
          toolResult,
        });
        const error = Object.assign(new Error('boom'), { status: 500, code: 'E1' });

        expect(
          compareTrajectories({ steps: [step({ error })] }, { steps: [step({ error: { code: 'E1', status: 500 } })] })
            .score,
        ).toBe(1);
        expect(
          compareTrajectories({ steps: [step({ n: new Number(1) })] }, { steps: [step({ n: new Number(2) })] }).score,
        ).toBe(0);
      });

      it('should not match steps with different toolArgs', () => {
        const a = { steps: [{ stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'hello' } }] };
        const b = { steps: [{ stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'world' } }] };

        const result = compareTrajectories(a, b);

        expect(result.score).toBe(0);
      });

      it('should not match steps with different toolResult', () => {
        const a = { steps: [{ stepType: 'tool_call' as const, name: 'search', toolResult: { count: 5 } }] };
        const b = { steps: [{ stepType: 'tool_call' as const, name: 'search', toolResult: { count: 10 } }] };

        const result = compareTrajectories(a, b);

        expect(result.score).toBe(0);
      });

      it('should not match steps with different stepType even if names match', () => {
        const a = { steps: [{ stepType: 'tool_call' as const, name: 'process' }] };
        const b = { steps: [{ stepType: 'workflow_step' as const, name: 'process' }] };

        const result = compareTrajectories(a, b);

        expect(result.score).toBe(0);
        expect(result.matchedSteps).toBe(0);
      });

      it('should match when expected step has no data-specific fields defined', () => {
        const a = {
          steps: [
            {
              stepType: 'tool_call' as const,
              name: 'search',
              toolArgs: { query: 'anything' },
              toolResult: { results: [] },
            },
          ],
        };
        // Expected step only specifies stepType, no toolArgs/toolResult → matches by name+type only
        const b = { steps: [{ stepType: 'tool_call' as const, name: 'search' }] };

        const result = compareTrajectories(a, b);

        expect(result.score).toBe(1);
      });

      it('should auto-compare data fields in strict mode', () => {
        const a = {
          steps: [
            { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'a' } },
            { stepType: 'tool_call' as const, name: 'summarize', toolArgs: { maxLen: 100 } },
          ],
        };
        const b = {
          steps: [
            { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'a' } },
            { stepType: 'tool_call' as const, name: 'summarize', toolArgs: { maxLen: 200 } },
          ],
        };

        const result = compareTrajectories(a, b, { ordering: 'strict' });

        // Position 0 matches, position 1 name matches but data doesn't -> not matched
        expect(result.matchedSteps).toBe(1);
        expect(result.score).toBe(0.5);
      });
    });

    describe('unordered mode', () => {
      it('should match steps regardless of order', () => {
        const a: Trajectory = {
          steps: [
            { stepType: 'tool_call' as const, name: 'summarize' },
            { stepType: 'tool_call' as const, name: 'search' },
          ],
        };
        const b: Trajectory = {
          steps: [
            { stepType: 'tool_call' as const, name: 'search' },
            { stepType: 'tool_call' as const, name: 'summarize' },
          ],
        };
        const result = compareTrajectories(a, b, { ordering: 'unordered' });
        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(2);
        expect(result.outOfOrderSteps).toEqual([]);
      });

      it('should detect missing steps', () => {
        const a: Trajectory = { steps: [{ stepType: 'tool_call' as const, name: 'search' }] };
        const b: Trajectory = {
          steps: [
            { stepType: 'tool_call' as const, name: 'search' },
            { stepType: 'tool_call' as const, name: 'summarize' },
          ],
        };
        const result = compareTrajectories(a, b, { ordering: 'unordered' });
        expect(result.score).toBe(0.5);
        expect(result.missingSteps).toEqual(['summarize']);
      });

      it('should detect extra steps', () => {
        const a: Trajectory = {
          steps: [
            { stepType: 'tool_call' as const, name: 'search' },
            { stepType: 'tool_call' as const, name: 'extra' },
          ],
        };
        const b: Trajectory = { steps: [{ stepType: 'tool_call' as const, name: 'search' }] };
        const result = compareTrajectories(a, b, { ordering: 'unordered' });
        expect(result.score).toBe(1);
        expect(result.extraSteps).toEqual(['extra']);
      });

      it('should give the same score in any order of loose and specific expected steps', () => {
        const actual: Trajectory = {
          steps: [
            { stepType: 'tool_call', name: 'search', toolArgs: { q: 'dogs' } },
            { stepType: 'tool_call', name: 'search', toolArgs: { q: 'cats' } },
          ],
        };
        const anySearch: ExpectedStep = { name: 'search' };
        const dogSearch: ExpectedStep = { stepType: 'tool_call', name: 'search', toolArgs: { q: 'dogs' } };

        for (const steps of [
          [anySearch, dogSearch],
          [dogSearch, anySearch],
        ]) {
          const result = compareTrajectories(actual, { steps }, { ordering: 'unordered' });
          expect(result.score).toBe(1);
          expect(result.missingSteps).toEqual([]);
        }
      });

      it('should compare tool results field by field when their toJSON depends on the key', () => {
        // toJSON gets '' for a field value and the field name when the whole step is serialized
        const result = (value: string) => ({ toJSON: (key: string) => (key === '' ? value : 'same') });
        const call = (q: number, toolResult: Record<string, unknown>): ToolCallStep => ({
          stepType: 'tool_call',
          name: 'fetch',
          toolArgs: { q },
          toolResult,
        });
        const actual: Trajectory = { steps: [call(1, result('A')), call(1, result('B')), call(2, result('B'))] };
        const anyQ1: ExpectedStep = { stepType: 'tool_call', name: 'fetch', toolArgs: { q: 1 } };
        const resultA: ExpectedStep = { stepType: 'tool_call', name: 'fetch', toolResult: result('A') };
        const resultB: ExpectedStep = { stepType: 'tool_call', name: 'fetch', toolResult: result('B') };

        for (const steps of [
          [anyQ1, resultA, resultB],
          [anyQ1, resultB, resultA],
          [resultB, anyQ1, resultA],
        ]) {
          expect(compareTrajectories(actual, { steps }, { ordering: 'unordered' }).score).toBe(1);
        }
      });
    });

    describe('ExpectedStep matching', () => {
      it('should match ExpectedStep by name only (no stepType)', () => {
        const actual: Trajectory = {
          steps: [
            { stepType: 'tool_call', name: 'search' },
            { stepType: 'model_generation', name: 'generate' },
          ],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'search' }, { name: 'generate' }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(2);
      });

      it('should match ExpectedStep by name + stepType', () => {
        const actual: Trajectory = {
          steps: [
            { stepType: 'tool_call', name: 'search' },
            { stepType: 'mcp_tool_call', name: 'search' },
          ],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'search', stepType: 'mcp_tool_call' }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.matchedSteps).toBe(1);
        expect(result.missingSteps).toEqual([]);
      });

      it('should fail to match when stepType does not match', () => {
        const actual: Trajectory = {
          steps: [{ stepType: 'tool_call', name: 'search' }],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'search', stepType: 'mcp_tool_call' }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.matchedSteps).toBe(0);
        expect(result.missingSteps).toEqual(['search']);
      });

      it('should match ExpectedStep when toolArgs match', () => {
        const actual: Trajectory = {
          steps: [{ stepType: 'tool_call', name: 'search', toolArgs: { query: 'hello' } }],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'search', stepType: 'tool_call', toolArgs: { query: 'hello' } }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(1);
      });

      it('should fail when expected toolArgs differ from actual', () => {
        const actual: Trajectory = {
          steps: [{ stepType: 'tool_call', name: 'search', toolArgs: { query: 'different' } }],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'search', stepType: 'tool_call', toolArgs: { query: 'hello' } }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.score).toBe(0);
        expect(result.matchedSteps).toBe(0);
      });

      it('should match provider_tool_call ExpectedStep when toolArgs match', () => {
        const actual: Trajectory = {
          steps: [{ stepType: 'provider_tool_call', name: 'web_search', toolArgs: { query: 'hello' }, success: true }],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'web_search', stepType: 'provider_tool_call', toolArgs: { query: 'hello' }, success: true }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(1);
      });

      it('should fail provider_tool_call ExpectedStep when toolArgs differ', () => {
        const actual: Trajectory = {
          steps: [{ stepType: 'provider_tool_call', name: 'web_search', toolArgs: { query: 'different' } }],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'web_search', stepType: 'provider_tool_call', toolArgs: { query: 'hello' } }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.matchedSteps).toBe(0);
        expect(result.missingSteps).toEqual(['web_search']);
      });

      it('should fail provider_tool_call ExpectedStep when toolResult differs', () => {
        const actual: Trajectory = {
          steps: [{ stepType: 'provider_tool_call', name: 'web_search', toolResult: { hits: 1 } }],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'web_search', stepType: 'provider_tool_call', toolResult: { hits: 2 } }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.matchedSteps).toBe(0);
        expect(result.missingSteps).toEqual(['web_search']);
      });

      it('should fail provider_tool_call ExpectedStep when success differs', () => {
        const actual: Trajectory = {
          steps: [{ stepType: 'provider_tool_call', name: 'web_search', toolArgs: { query: 'hello' }, success: false }],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'web_search', stepType: 'provider_tool_call', toolArgs: { query: 'hello' }, success: true }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.matchedSteps).toBe(0);
        expect(result.missingSteps).toEqual(['web_search']);
      });

      it('should match by name+type only when no data fields are specified', () => {
        const actual: Trajectory = {
          steps: [{ stepType: 'tool_call', name: 'search', toolArgs: { query: 'anything' } }],
        };
        const expected: { steps: ExpectedStep[] } = {
          // No toolArgs specified → data comparison skipped, matches by name+type
          steps: [{ name: 'search', stepType: 'tool_call' }],
        };

        const result = compareTrajectories(actual, expected);
        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(1);
      });

      it('should work with unordered mode and ExpectedStep', () => {
        const actual: Trajectory = {
          steps: [
            { stepType: 'tool_call', name: 'summarize' },
            { stepType: 'tool_call', name: 'search' },
          ],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'search' }, { name: 'summarize' }],
        };

        const result = compareTrajectories(actual, expected, { ordering: 'unordered' });
        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(2);
      });

      it('should work with strict mode and ExpectedStep', () => {
        const actual: Trajectory = {
          steps: [
            { stepType: 'tool_call', name: 'search' },
            { stepType: 'tool_call', name: 'summarize' },
          ],
        };
        const expected: { steps: ExpectedStep[] } = {
          steps: [{ name: 'search' }, { name: 'summarize' }],
        };

        const result = compareTrajectories(actual, expected, { ordering: 'strict' });
        expect(result.score).toBe(1);
      });

      it('should handle mixed Trajectory (auto-normalized) and ExpectedStep inputs', () => {
        // When a Trajectory is passed as expected, it should be auto-normalized
        const actual: Trajectory = {
          steps: [{ stepType: 'tool_call', name: 'search', toolArgs: { q: 'test' } }],
        };
        const expectedAsTrajectory: Trajectory = {
          steps: [{ stepType: 'tool_call', name: 'search', toolArgs: { q: 'test' } }],
        };

        const result = compareTrajectories(actual, expectedAsTrajectory);
        expect(result.score).toBe(1);
        expect(result.matchedSteps).toBe(1);
      });
    });
  });

  describe('checkTrajectoryEfficiency', () => {
    it.each([undefined, NaN, Infinity, -1])('rejects missing or invalid token counts: %s', count => {
      for (const field of ['promptTokens', 'completionTokens'] as const) {
        const trajectory: Trajectory = {
          steps: [
            { stepType: 'model_generation', name: 'model', promptTokens: 0, completionTokens: 0, [field]: count },
          ],
        };
        expect(() => checkTrajectoryEfficiency(trajectory, { maxTotalTokens: 10 })).toThrow(/token/i);
      }
    });

    it.each([{ steps: [] }, { steps: [{ stepType: 'tool_call' as const, name: 'search' }] }])(
      'rejects a token budget without model-generation evidence',
      ({ steps }) => {
        expect(() => checkTrajectoryEfficiency({ steps }, { maxTotalTokens: 10 })).toThrow(/token/i);
      },
    );

    it.each([undefined, NaN, Infinity, -1])('rejects missing or invalid duration: %s', duration => {
      const steps: Trajectory['steps'] = [{ stepType: 'tool_call', name: 'search', durationMs: duration }];
      expect(() => checkTrajectoryEfficiency({ steps }, { maxTotalDurationMs: 10 })).toThrow(/duration/i);
      if (duration !== undefined) {
        expect(() =>
          checkTrajectoryEfficiency(
            { steps: [{ ...steps[0]!, durationMs: 0 }], totalDurationMs: duration },
            { maxTotalDurationMs: 10 },
          ),
        ).toThrow(/duration/i);
      }
    });

    it('rejects empty or partially measured duration fallback', () => {
      for (const steps of [
        [],
        [
          { stepType: 'tool_call' as const, name: 'a', durationMs: 0 },
          { stepType: 'tool_call' as const, name: 'b' },
        ],
      ]) {
        expect(() => checkTrajectoryEfficiency({ steps }, { maxTotalDurationMs: 10 })).toThrow(/duration/i);
      }
    });

    it('preserves measured zeros and checks positive usage against a zero budget', () => {
      const trajectory: Trajectory = {
        steps: [{ stepType: 'model_generation', name: 'model', promptTokens: 0, completionTokens: 0 }],
        totalDurationMs: 0,
      };
      expect(checkTrajectoryEfficiency(trajectory, { maxTotalTokens: 0, maxTotalDurationMs: 0 }).score).toBe(1);
      expect(checkTrajectoryEfficiency({ steps: [], totalDurationMs: 0 }, { maxTotalDurationMs: 0 }).score).toBe(1);
      expect(
        checkTrajectoryEfficiency(
          {
            steps: [{ stepType: 'model_generation', name: 'model', promptTokens: 1, completionTokens: 0 }],
            totalDurationMs: 1,
          },
          { maxTotalTokens: 0, maxTotalDurationMs: 0, noRedundantCalls: false },
        ).score,
      ).toBe(0);
    });

    it('counts nested model generations once and rejects incomplete nested counts', () => {
      const nested: Trajectory['steps'][number] = {
        stepType: 'model_generation',
        name: 'inner',
        promptTokens: 20,
        completionTokens: 30,
      };
      const trajectory: Trajectory = {
        steps: [
          {
            stepType: 'model_generation',
            name: 'outer',
            promptTokens: 2,
            completionTokens: 3,
            children: [
              {
                stepType: 'tool_call',
                name: 'delegate',
                children: [{ stepType: 'agent_run', name: 'agent', children: [nested] }],
              },
            ],
          },
        ],
      };
      expect(checkTrajectoryEfficiency(trajectory, { maxTotalTokens: 10 })).toMatchObject({
        totalTokens: 55,
        overTokenBudget: true,
      });
      nested.completionTokens = undefined;
      expect(() => checkTrajectoryEfficiency(trajectory, { maxTotalTokens: 10 })).toThrow(/token/i);
    });

    it('uses top-level duration without adding nested durations', () => {
      const trajectory: Trajectory = {
        steps: [
          {
            stepType: 'agent_run',
            name: 'agent',
            durationMs: 10,
            children: [{ stepType: 'tool_call', name: 'search', durationMs: 8 }],
          },
          { stepType: 'tool_call', name: 'finish', durationMs: 2 },
        ],
      };
      expect(checkTrajectoryEfficiency(trajectory, { maxTotalDurationMs: 12 }).totalDurationMs).toBe(12);
      expect(
        checkTrajectoryEfficiency({ ...trajectory, totalDurationMs: 5 }, { maxTotalDurationMs: 5 }).totalDurationMs,
      ).toBe(5);
    });

    it('does not require measurements for unrelated checks', () => {
      const unknown: Trajectory = { steps: [{ stepType: 'model_generation', name: 'model' }] };
      expect(checkTrajectoryEfficiency(unknown, { maxSteps: 1 }).score).toBe(1);
      expect(checkTrajectoryEfficiency(unknown).score).toBe(1);
      expect(checkTrajectoryEfficiency({ ...unknown, totalDurationMs: 0 }, { maxTotalDurationMs: 0 }).score).toBe(1);
      expect(
        checkTrajectoryEfficiency(
          { steps: [{ stepType: 'model_generation', name: 'model', promptTokens: 0, completionTokens: 0 }] },
          { maxTotalTokens: 0 },
        ).score,
      ).toBe(1);
    });

    it.each([NaN, Infinity, -1])('rejects invalid configured limits: %s', limit => {
      for (const field of ['maxSteps', 'maxTotalTokens', 'maxTotalDurationMs'] as const) {
        expect(() =>
          checkTrajectoryEfficiency(
            {
              steps: [{ stepType: 'model_generation', name: 'model', promptTokens: 0, completionTokens: 0 }],
              totalDurationMs: 0,
            },
            { [field]: limit },
          ),
        ).toThrow(/budget/i);
      }
    });

    it('rejects non-finite measurement totals', () => {
      expect(() =>
        checkTrajectoryEfficiency(
          {
            steps: [
              {
                stepType: 'model_generation',
                name: 'model',
                promptTokens: Number.MAX_VALUE,
                completionTokens: Number.MAX_VALUE,
              },
            ],
          },
          { maxTotalTokens: 10 },
        ),
      ).toThrow(/token/i);
      expect(() =>
        checkTrajectoryEfficiency(
          {
            steps: [
              { stepType: 'tool_call', name: 'a', durationMs: Number.MAX_VALUE },
              { stepType: 'tool_call', name: 'b', durationMs: Number.MAX_VALUE },
            ],
          },
          { maxTotalDurationMs: 10 },
        ),
      ).toThrow(/duration/i);
    });

    it('should return score 1.0 when all budgets are met and no redundancy', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search' },
          { stepType: 'tool_call' as const, name: 'summarize' },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { maxSteps: 5 });
      expect(result.score).toBe(1);
      expect(result.overStepBudget).toBe(false);
      expect(result.redundantCalls).toEqual([]);
    });

    it('should penalize when step budget is exceeded', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'a' },
          { stepType: 'tool_call' as const, name: 'b' },
          { stepType: 'tool_call' as const, name: 'c' },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { maxSteps: 2 });
      expect(result.overStepBudget).toBe(true);
      expect(result.score).toBeLessThan(1);
    });

    it('should detect redundant consecutive tool calls with same args', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'test' } },
          { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'test' } },
          { stepType: 'tool_call' as const, name: 'summarize' },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { noRedundantCalls: true });
      expect(result.redundantCalls).toHaveLength(1);
      expect(result.redundantCalls[0]!.name).toBe('search');
      expect(result.score).toBeLessThan(1);
    });

    it('should flag a repeated tool call whose args keys are in a different order', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'weather', toolArgs: { city: 'NYC', unit: 'C' } },
          { stepType: 'tool_call' as const, name: 'weather', toolArgs: { unit: 'C', city: 'NYC' } },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { noRedundantCalls: true });
      expect(result.redundantCalls).toEqual([{ name: 'weather', index: 1 }]);
    });

    it('should not flag different consecutive tool calls as redundant', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'foo' } },
          { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'bar' } },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { noRedundantCalls: true });
      expect(result.redundantCalls).toEqual([]);
      expect(result.score).toBe(1);
    });

    it('should detect redundant consecutive tool calls nested inside an agent_run', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'test' } },
          {
            stepType: 'agent_run' as const,
            name: 'subagent',
            children: [
              { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'test' } },
              { stepType: 'tool_call' as const, name: 'lookup', toolArgs: { id: 1 } },
              { stepType: 'tool_call' as const, name: 'lookup', toolArgs: { id: 1 } },
              { stepType: 'tool_call' as const, name: 'lookup', toolArgs: { id: 2 } },
            ],
          },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { noRedundantCalls: true });
      expect(result.redundantCalls).toEqual([{ name: 'lookup', index: 2 }]);
      expect(result.score).toBeLessThan(1);
    });

    it('should detect redundant tool calls separated by processor_run and model_generation steps', () => {
      const trajectory: Trajectory = {
        steps: [
          {
            stepType: 'agent_run' as const,
            name: 'agent',
            children: [
              { stepType: 'model_generation' as const, name: 'model' },
              { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'test' } },
              { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
              { stepType: 'model_generation' as const, name: 'model' },
              { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'test' } },
            ],
          },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { noRedundantCalls: true });
      expect(result.redundantCalls).toEqual([{ name: 'search', index: 1 }]);
    });

    it('should not flag identical tool calls separated by a different tool call', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'test' } },
          { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
          { stepType: 'tool_call' as const, name: 'lookup', toolArgs: { id: 1 } },
          { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
          { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'test' } },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { noRedundantCalls: true });
      expect(result.redundantCalls).toEqual([]);
    });

    it('should not flag tool calls with different args separated by processor_run', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'a' } },
          { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
          { stepType: 'tool_call' as const, name: 'search', toolArgs: { q: 'b' } },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { noRedundantCalls: true });
      expect(result.redundantCalls).toEqual([]);
    });

    it('should check token budget from model_generation steps', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'model_generation' as const, name: 'gen1', promptTokens: 100, completionTokens: 50 },
          { stepType: 'model_generation' as const, name: 'gen2', promptTokens: 200, completionTokens: 100 },
        ],
      };
      const result = checkTrajectoryEfficiency(trajectory, { maxTotalTokens: 300 });
      expect(result.totalTokens).toBe(450);
      expect(result.overTokenBudget).toBe(true);
      expect(result.score).toBeLessThan(1);
    });

    it('should check duration budget', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'a', durationMs: 500 },
          { stepType: 'tool_call' as const, name: 'b', durationMs: 700 },
        ],
        totalDurationMs: 1200,
      };
      const result = checkTrajectoryEfficiency(trajectory, { maxTotalDurationMs: 1000 });
      expect(result.totalDurationMs).toBe(1200);
      expect(result.overDurationBudget).toBe(true);
      expect(result.score).toBeLessThan(1);
    });

    it('should return score 1.0 when no budgets are configured and no redundancy', () => {
      const trajectory: Trajectory = { steps: [{ stepType: 'tool_call' as const, name: 'a' }] };
      const result = checkTrajectoryEfficiency(trajectory, {});
      expect(result.score).toBe(1);
    });
  });

  describe('checkTrajectoryBlacklist', () => {
    it('should detect blacklisted tools nested inside agent_run and workflow_step', () => {
      const oneLevel: Trajectory = {
        steps: [
          {
            stepType: 'agent_run' as const,
            name: 'subagent',
            children: [{ stepType: 'tool_call' as const, name: 'deleteAll' }],
          },
        ],
      };
      const oneLevelResult = checkTrajectoryBlacklist(oneLevel, { blacklistedTools: ['deleteAll'] });
      expect(oneLevelResult.score).toBe(0);
      expect(oneLevelResult.violatedTools).toEqual(['deleteAll']);

      const twoLevels: Trajectory = {
        steps: [
          {
            stepType: 'workflow_step' as const,
            name: 'step1',
            children: [
              {
                stepType: 'agent_run' as const,
                name: 'agent',
                children: [
                  {
                    stepType: 'tool_call' as const,
                    name: 'delegate',
                    children: [{ stepType: 'tool_call' as const, name: 'dropTable' }],
                  },
                ],
              },
            ],
          },
        ],
      };
      const twoLevelResult = checkTrajectoryBlacklist(twoLevels, { blacklistedTools: ['dropTable'] });
      expect(twoLevelResult.score).toBe(0);
      expect(twoLevelResult.violatedTools).toEqual(['dropTable']);
      expect(checkTrajectoryBlacklist(twoLevels, { blacklistedTools: ['deleteAll'] }).score).toBe(1);
    });

    it('should match blacklisted sequences within a nested list but not across nesting levels', () => {
      const nested: Trajectory = {
        steps: [
          {
            stepType: 'agent_run' as const,
            name: 'subagent',
            children: [
              { stepType: 'tool_call' as const, name: 'escalate' },
              { stepType: 'tool_call' as const, name: 'deleteAll' },
            ],
          },
        ],
      };
      expect(
        checkTrajectoryBlacklist(nested, { blacklistedSequences: [['escalate', 'deleteAll']] }).violatedSequences,
      ).toEqual([['escalate', 'deleteAll']]);

      const split: Trajectory = {
        steps: [
          {
            stepType: 'agent_run' as const,
            name: 'escalate',
            children: [{ stepType: 'tool_call' as const, name: 'deleteAll' }],
          },
        ],
      };
      expect(checkTrajectoryBlacklist(split, { blacklistedSequences: [['escalate', 'deleteAll']] }).score).toBe(1);
    });

    it('should return score 1.0 when no violations are found', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search' },
          { stepType: 'tool_call' as const, name: 'summarize' },
        ],
      };
      const result = checkTrajectoryBlacklist(trajectory, {
        blacklistedTools: ['deleteAll', 'dropTable'],
      });
      expect(result.score).toBe(1);
      expect(result.violatedTools).toEqual([]);
    });

    it('should return score 0 when a blacklisted tool is found', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search' },
          { stepType: 'tool_call' as const, name: 'deleteAll' },
        ],
      };
      const result = checkTrajectoryBlacklist(trajectory, {
        blacklistedTools: ['deleteAll'],
      });
      expect(result.score).toBe(0);
      expect(result.violatedTools).toEqual(['deleteAll']);
    });

    it('should detect blacklisted sequences', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'auth' },
          { stepType: 'tool_call' as const, name: 'escalate' },
          { stepType: 'tool_call' as const, name: 'admin' },
        ],
      };
      const result = checkTrajectoryBlacklist(trajectory, {
        blacklistedSequences: [['escalate', 'admin']],
      });
      expect(result.score).toBe(0);
      expect(result.violatedSequences).toEqual([['escalate', 'admin']]);
    });

    it('should not flag non-contiguous sequence matches', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'escalate' },
          { stepType: 'tool_call' as const, name: 'search' },
          { stepType: 'tool_call' as const, name: 'admin' },
        ],
      };
      const result = checkTrajectoryBlacklist(trajectory, {
        blacklistedSequences: [['escalate', 'admin']],
      });
      expect(result.score).toBe(1);
      expect(result.violatedSequences).toEqual([]);
    });

    it('should report both tool and sequence violations', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'deleteAll' },
          { stepType: 'tool_call' as const, name: 'escalate' },
          { stepType: 'tool_call' as const, name: 'admin' },
        ],
      };
      const result = checkTrajectoryBlacklist(trajectory, {
        blacklistedTools: ['deleteAll'],
        blacklistedSequences: [['escalate', 'admin']],
      });
      expect(result.score).toBe(0);
      expect(result.violatedTools).toEqual(['deleteAll']);
      expect(result.violatedSequences).toEqual([['escalate', 'admin']]);
    });

    // Trace-derived trajectories nest tool calls under model_generation and interleave processor_run steps
    const sequenceMessageTrajectory: Trajectory = {
      steps: [
        { stepType: 'tool_call' as const, name: 'searchCorpus' },
        { stepType: 'tool_call' as const, name: 'lookupSource' },
      ],
    };
    const sequenceTraceTrajectory: Trajectory = {
      steps: [
        { stepType: 'processor_run' as const, name: 'input-processor', processorId: 'p' },
        {
          stepType: 'model_generation' as const,
          name: 'model',
          children: [
            { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
            { stepType: 'tool_call' as const, name: 'searchCorpus' },
            { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
            { stepType: 'tool_call' as const, name: 'lookupSource' },
            { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
          ],
        },
      ],
    };

    it('should detect blacklisted sequences separated by processor_run steps in a trace trajectory', () => {
      const result = checkTrajectoryBlacklist(sequenceTraceTrajectory, {
        blacklistedSequences: [['searchCorpus', 'lookupSource']],
      });
      expect(result.score).toBe(0);
      expect(result.violatedSequences).toEqual([['searchCorpus', 'lookupSource']]);
    });

    it('should not flag sequences separated by another tool call in a trace trajectory', () => {
      const trajectory: Trajectory = {
        steps: [
          {
            stepType: 'model_generation' as const,
            name: 'model',
            children: [
              { stepType: 'tool_call' as const, name: 'searchCorpus' },
              { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
              { stepType: 'tool_call' as const, name: 'summarize' },
              { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
              { stepType: 'tool_call' as const, name: 'lookupSource' },
            ],
          },
        ],
      };
      const result = checkTrajectoryBlacklist(trajectory, {
        blacklistedSequences: [['searchCorpus', 'lookupSource']],
      });
      expect(result.score).toBe(1);
      expect(result.violatedSequences).toEqual([]);
    });

    it('should return the same result for message and trace trajectories of the same run', () => {
      const options = {
        blacklistedTools: ['lookupSource'],
        blacklistedSequences: [
          ['searchCorpus', 'lookupSource'],
          ['lookupSource', 'searchCorpus'],
        ],
      };
      expect(checkTrajectoryBlacklist(sequenceTraceTrajectory, options)).toEqual(
        checkTrajectoryBlacklist(sequenceMessageTrajectory, options),
      );
    });
  });

  describe('analyzeToolFailures', () => {
    it('should return score 1.0 and no patterns for clean trajectory', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search', success: true },
          { stepType: 'tool_call' as const, name: 'summarize', success: true },
        ],
      };
      const result = analyzeToolFailures(trajectory);
      expect(result.score).toBe(1);
      expect(result.patterns).toEqual([]);
      expect(result.totalRetries).toBe(0);
    });

    it('should detect retry patterns when tool fails and is called again', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search', success: false },
          { stepType: 'tool_call' as const, name: 'search', success: true },
        ],
      };
      const result = analyzeToolFailures(trajectory);
      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0]!.toolName).toBe('search');
      expect(result.patterns[0]!.retryCount).toBe(1);
      expect(result.patterns[0]!.eventuallySucceeded).toBe(true);
      expect(result.totalRetries).toBe(1);
    });

    it('should penalize excessive retries beyond threshold', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'search', success: false },
          { stepType: 'tool_call' as const, name: 'search', success: false },
          { stepType: 'tool_call' as const, name: 'search', success: false },
          { stepType: 'tool_call' as const, name: 'search', success: true },
        ],
      };
      const result = analyzeToolFailures(trajectory, { maxRetriesPerTool: 2 });
      expect(result.excessiveRetryTools).toEqual(['search']);
      expect(result.score).toBeLessThan(1);
    });

    it('should detect fallback to alternative tool', () => {
      const trajectory: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'primarySearch', success: false },
          { stepType: 'tool_call' as const, name: 'primarySearch', success: false },
          { stepType: 'tool_call' as const, name: 'fallbackSearch', success: true },
        ],
      };
      const result = analyzeToolFailures(trajectory);
      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0]!.fellBackToAlternative).toBe(true);
      expect(result.patterns[0]!.alternativeTool).toBe('fallbackSearch');
    });

    it('should return score 1.0 for trajectory with no tool calls', () => {
      const trajectory: Trajectory = { steps: [{ stepType: 'model_generation' as const, name: 'gen' }] };
      const result = analyzeToolFailures(trajectory);
      expect(result.score).toBe(1);
      expect(result.patterns).toEqual([]);
    });

    // Trace-derived trajectories nest tool calls under model_generation and interleave processor_run steps
    const flakyMessageTrajectory: Trajectory = {
      steps: [
        { stepType: 'tool_call' as const, name: 'flakySearch', success: false },
        { stepType: 'tool_call' as const, name: 'flakySearch', success: true },
        { stepType: 'tool_call' as const, name: 'summarize', success: true },
      ],
    };
    const flakyTraceTrajectory: Trajectory = {
      steps: [
        { stepType: 'processor_run' as const, name: 'input-processor', processorId: 'p' },
        {
          stepType: 'model_generation' as const,
          name: 'model',
          children: [
            { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
            { stepType: 'tool_call' as const, name: 'flakySearch', success: false },
            { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
            { stepType: 'tool_call' as const, name: 'flakySearch', success: true },
            { stepType: 'processor_run' as const, name: 'processor', processorId: 'p' },
            { stepType: 'tool_call' as const, name: 'summarize', success: true },
          ],
        },
        { stepType: 'processor_run' as const, name: 'output-processor', processorId: 'p' },
      ],
    };

    it('should detect retries nested under model_generation with interleaved processor_run steps', () => {
      const result = analyzeToolFailures(flakyTraceTrajectory, { maxRetriesPerTool: 0 });
      expect(result.totalRetries).toBe(1);
      expect(result.score).toBe(0.8);
      expect(result.excessiveRetryTools).toEqual(['flakySearch']);
      expect(result.patterns).toEqual([
        {
          toolName: 'flakySearch',
          retryCount: 1,
          fellBackToAlternative: false,
          alternativeTool: undefined,
          eventuallySucceeded: true,
        },
      ]);
    });

    it('should return the same result for message and trace trajectories of the same run', () => {
      for (const maxRetriesPerTool of [0, 2]) {
        expect(analyzeToolFailures(flakyTraceTrajectory, { maxRetriesPerTool })).toEqual(
          analyzeToolFailures(flakyMessageTrajectory, { maxRetriesPerTool }),
        );
      }
    });

    it('should not group calls to the same tool across different sibling lists', () => {
      const trajectory: Trajectory = {
        steps: [
          {
            stepType: 'agent_run' as const,
            name: 'agent-a',
            children: [{ stepType: 'tool_call' as const, name: 'flakySearch', success: false }],
          },
          {
            stepType: 'agent_run' as const,
            name: 'agent-b',
            children: [{ stepType: 'tool_call' as const, name: 'flakySearch', success: true }],
          },
        ],
      };
      const result = analyzeToolFailures(trajectory, { maxRetriesPerTool: 0 });
      expect(result.totalRetries).toBe(0);
      expect(result.score).toBe(1);
    });

    it('should group retries across model_generation siblings like the message trajectory does', () => {
      // Each model_generation is one model step of the same agent run, so its tool calls
      // belong to one tool-level list, matching what extractTrajectory gives for the same run.
      const trajectory: Trajectory = {
        steps: [
          {
            stepType: 'model_generation' as const,
            name: 'model',
            children: [{ stepType: 'tool_call' as const, name: 'flakySearch', success: false }],
          },
          {
            stepType: 'model_generation' as const,
            name: 'model',
            children: [{ stepType: 'tool_call' as const, name: 'flakySearch', success: true }],
          },
        ],
      };
      const flat: Trajectory = {
        steps: [
          { stepType: 'tool_call' as const, name: 'flakySearch', success: false },
          { stepType: 'tool_call' as const, name: 'flakySearch', success: true },
        ],
      };
      const result = analyzeToolFailures(trajectory, { maxRetriesPerTool: 0 });
      expect(result.totalRetries).toBe(1);
      expect(result.totalRetries).toBe(analyzeToolFailures(flat, { maxRetriesPerTool: 0 }).totalRetries);
    });
  });

  describe('trace-derived trajectories (tool-level view)', () => {
    // Shape produced by extractTrajectoryFromTrace for an agent run: tool calls nest under
    // model_generation, with processor_run steps beside and between them.
    const traceTrajectory = (): Trajectory => ({
      steps: [
        { stepType: 'processor_run' as const, name: 'input-processor', processorId: 'p' },
        {
          stepType: 'model_generation' as const,
          name: 'llm',
          promptTokens: 100,
          completionTokens: 20,
          children: [
            { stepType: 'tool_call' as const, name: 'searchCorpus', toolArgs: { q: 'x' } },
            { stepType: 'processor_run' as const, name: 'step-processor', processorId: 'p' },
            { stepType: 'tool_call' as const, name: 'lookupSource', toolArgs: { id: 1 } },
          ],
        },
      ],
    });

    describe('toToolLevelSteps', () => {
      it('returns flat tool-call lists unchanged', () => {
        const steps = [
          { stepType: 'tool_call' as const, name: 'a' },
          { stepType: 'tool_call' as const, name: 'b' },
        ];
        expect(toToolLevelSteps(steps)).toEqual(steps);
      });

      it('drops processor_run and hoists model_generation children', () => {
        expect(toToolLevelSteps(traceTrajectory().steps).map(s => s.name)).toEqual(['searchCorpus', 'lookupSource']);
      });

      it('keeps other container steps with their children intact', () => {
        const agentStep = {
          stepType: 'agent_run' as const,
          name: 'subAgent',
          children: [{ stepType: 'model_generation' as const, name: 'llm' }],
        };
        const result = toToolLevelSteps([
          { stepType: 'model_generation' as const, name: 'llm', children: [agentStep] },
        ]);
        expect(result).toEqual([agentStep]);
      });
    });

    it('compareTrajectories scores a correct run 1 for every ordering', () => {
      for (const ordering of ['strict', 'relaxed', 'unordered'] as const) {
        const result = compareTrajectories(
          traceTrajectory(),
          { steps: [{ name: 'searchCorpus' }, { name: 'lookupSource' }] },
          { ordering },
        );
        expect(result.score, ordering).toBe(1);
      }
    });

    it('compareTrajectories still compares raw steps when expectations target container steps', () => {
      const result = compareTrajectories(
        traceTrajectory(),
        {
          steps: [
            { name: 'input-processor', stepType: 'processor_run' },
            { name: 'llm', stepType: 'model_generation' },
          ],
        },
        { ordering: 'strict' },
      );
      expect(result.score).toBe(1);
    });

    it('checkTrajectoryEfficiency counts tool-level steps and still counts model_generation tokens', () => {
      // Raw top level is a single model_generation step wrapping two tool calls.
      const trajectory: Trajectory = { steps: traceTrajectory().steps.slice(1) };
      const result = checkTrajectoryEfficiency(trajectory, { maxSteps: 2, maxTotalTokens: 1000 });
      expect(result.totalSteps).toBe(2);
      expect(result.overStepBudget).toBe(false);
      expect(result.totalTokens).toBe(120);
    });

    it('checkTrajectoryBlacklist matches sequences across processor_run steps', () => {
      const result = checkTrajectoryBlacklist(traceTrajectory(), {
        blacklistedSequences: [['searchCorpus', 'lookupSource']],
      });
      expect(result.score).toBe(0);
      expect(result.violatedSequences).toEqual([['searchCorpus', 'lookupSource']]);
    });

    it('analyzeToolFailures sees retries nested under model_generation', () => {
      const trajectory: Trajectory = {
        steps: [
          {
            stepType: 'model_generation' as const,
            name: 'llm',
            children: [
              { stepType: 'tool_call' as const, name: 'fetch', success: false },
              { stepType: 'processor_run' as const, name: 'p', processorId: 'p' },
              { stepType: 'tool_call' as const, name: 'fetch', success: false },
              { stepType: 'tool_call' as const, name: 'fetch', success: false },
              { stepType: 'tool_call' as const, name: 'fetch', success: true },
            ],
          },
        ],
      };
      const result = analyzeToolFailures(trajectory, { maxRetriesPerTool: 1 });
      expect(result.patterns).toHaveLength(1);
      expect(result.patterns[0]!.toolName).toBe('fetch');
      expect(result.score).toBeLessThan(1);
    });
  });

  describe('message/trace parity', () => {
    type SpanRecordInput = Parameters<typeof extractTrajectoryFromTrace>[0][number];
    const t0 = new Date('2026-01-01T00:00:00.000Z').getTime();
    const span = (
      spanId: string,
      parentSpanId: string | undefined,
      spanType: string,
      name: string,
      offsetMs: number,
      extra: Record<string, unknown> = {},
    ): SpanRecordInput =>
      ({
        traceId: 'trace-1',
        spanId,
        parentSpanId,
        spanType,
        name,
        startedAt: new Date(t0 + offsetMs),
        endedAt: new Date(t0 + offsetMs + 5),
        ...extra,
      }) as unknown as SpanRecordInput;

    // One agent run that calls searchCorpus then lookupSource, recorded both ways.
    const traceSpans = [
      span('agent', undefined, 'agent_run', 'agent', 0),
      span('proc-in', 'agent', 'processor_run', 'input-processor', 1),
      span('gen', 'agent', 'model_generation', 'llm', 2),
      span('step-1', 'gen', 'model_step', 'step 1', 3),
      span('tool-1', 'step-1', 'tool_call', 'searchCorpus', 4, {
        entityId: 'searchCorpus',
        input: { q: 'x' },
        output: { hits: 1 },
      }),
      span('proc-step', 'gen', 'processor_run', 'step-processor', 10),
      span('step-2', 'gen', 'model_step', 'step 2', 20),
      span('tool-2', 'step-2', 'tool_call', 'lookupSource', 21, {
        entityId: 'lookupSource',
        input: { id: 1 },
        output: { title: 't' },
      }),
    ];
    const messageOutput: ScorerRunOutputForAgent = [
      createTestMessage({
        content: 'done',
        role: 'assistant',
        id: 'msg-1',
        toolInvocations: [
          createToolInvocation({
            toolCallId: 'c1',
            toolName: 'searchCorpus',
            args: { q: 'x' },
            result: { hits: 1 },
            state: 'result',
          }),
          createToolInvocation({
            toolCallId: 'c2',
            toolName: 'lookupSource',
            args: { id: 1 },
            result: { title: 't' },
            state: 'result',
          }),
        ],
      }),
    ];

    const traceShape = extractTrajectoryFromTrace(traceSpans);
    const messageShape = extractTrajectory(messageOutput);

    it('trace extraction nests tool calls under model_generation', () => {
      expect(traceShape.steps.map(s => s.stepType)).toEqual(['processor_run', 'model_generation']);
    });

    it('gives identical results from every flat check', () => {
      const run = (trajectory: Trajectory) => ({
        accuracy: (['strict', 'relaxed', 'unordered'] as const).map(
          ordering =>
            compareTrajectories(
              trajectory,
              { steps: [{ name: 'searchCorpus' }, { name: 'lookupSource' }] },
              { ordering },
            ).score,
        ),
        steps: checkTrajectoryEfficiency(trajectory, { maxSteps: 2, noRedundantCalls: true }).totalSteps,
        blacklist: checkTrajectoryBlacklist(trajectory, { blacklistedSequences: [['searchCorpus', 'lookupSource']] })
          .score,
        toolFailures: analyzeToolFailures(trajectory).score,
      });

      expect(run(traceShape)).toEqual(run(messageShape));
      expect(run(traceShape).accuracy).toEqual([1, 1, 1]);
    });
  });
});
