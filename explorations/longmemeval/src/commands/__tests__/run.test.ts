import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PrepareCommand } from '../prepare';
import { RunCommand } from '../run';
import { rm, readdir, readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { AgentConfig } from '@mastra/core/agent';
import { createMockEmbedding } from '../../test-utils/mock-embeddings';

const { agentPrompts, observerPrompts, OBSERVATION } = vi.hoisted(() => ({
  agentPrompts: [] as string[],
  observerPrompts: [] as string[],
  OBSERVATION: 'User told me their favourite colour is blue',
}));

// Use fixture embeddings instead of the disk-cached OpenAI embedder
vi.mock('../../embeddings/cached-openai-provider', () => ({
  cachedOpenAI: { embedding: vi.fn(() => createMockEmbedding()) },
}));

// Gemini is the Observer/Reflector during prepare. Record one observation for every thread the
// Observer is shown, echoing back the (obscured) thread ids it was given.
vi.mock('@ai-sdk/google', async () => {
  const { MockLanguageModelV2 } = await import('../../test-utils/mock-model');
  const model = new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => {
      const promptText = JSON.stringify(prompt);
      observerPrompts.push(promptText);
      const threadIds = [...new Set([...promptText.matchAll(/<thread id=\\"([^"\\]+)\\">/g)].map(m => m[1]))];
      const threads = threadIds.map(id => `<thread id="${id}">\n* 🔴 (09:00) ${OBSERVATION}\n</thread>`);
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        content: [{ type: 'text', text: `<observations>\n${threads.join('\n')}\n</observations>` }],
        warnings: [],
      };
    },
  });
  return { google: () => model };
});

// The benchmark agents use routed model ids (`openai/gpt-4o`); answer locally and record what the
// agent was sent so tests can check that prepared memory reaches the prompt.
vi.mock('@mastra/core/agent', async importOriginal => {
  const original = await importOriginal<typeof import('@mastra/core/agent')>();
  const { MockLanguageModelV2 } = await import('../../test-utils/mock-model');
  const model = new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => {
      agentPrompts.push(JSON.stringify(prompt));
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'stop',
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        content: [{ type: 'text', text: 'Blue' }],
        warnings: [],
      };
    },
  });
  class Agent extends original.Agent {
    constructor(config: AgentConfig) {
      super({ ...config, model: typeof config.model === 'string' ? model : config.model });
    }
  }
  return { ...original, Agent };
});

// Judging answers is a separate LLM call; score every answer as correct.
vi.mock('../../evaluation/longmemeval-metric', () => {
  class MockLongMemEvalMetric {
    measure = vi.fn().mockResolvedValue({ score: 1 });
  }
  return { LongMemEvalMetric: MockLongMemEvalMetric };
});

vi.mock('../../data/loader', async () => {
  const { testQuestions } = await import('../../test-utils/command-fixtures');
  class MockDatasetLoader {
    loadDataset = vi.fn().mockResolvedValue(testQuestions);
  }
  return { DatasetLoader: MockDatasetLoader };
});

// chalk is used for console colours only; return text unchanged for any style.
vi.mock('chalk', () => {
  const style: any = new Proxy((str: string) => str, { get: () => style });
  return { default: style };
});

vi.mock('ora', async () => {
  const { createSpinner } = await import('../../test-utils/command-fixtures');
  return { default: () => createSpinner() };
});

describe('RunCommand', () => {
  let command: RunCommand;
  let testDir: string;
  let preparedDataDir: string;
  let outputDir: string;

  beforeEach(async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    agentPrompts.length = 0;
    testDir = join(tmpdir(), `run-test-${Date.now()}`);
    preparedDataDir = join(testDir, 'prepared-data');
    outputDir = join(testDir, 'results');

    // Prepare with the real command so the run reads the same files a benchmark run would.
    const prepare = new PrepareCommand();
    (prepare as any).baseDir = preparedDataDir;
    await prepare.run({ dataset: 'longmemeval_s', memoryConfig: 'semantic-recall' });
    agentPrompts.length = 0;

    command = new RunCommand();
    (command as any).preparedDataDir = preparedDataDir;
    (command as any).outputDir = outputDir;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (existsSync(testDir)) {
      await rm(testDir, { recursive: true });
    }
  });

  describe('run', () => {
    it('answers each prepared question with its stored conversation in context', async () => {
      const metrics = await command.run({
        dataset: 'longmemeval_s',
        memoryConfig: 'semantic-recall',
        preparedDataDir,
        outputDir,
      });

      expect(metrics.total_questions).toBe(2);
      expect(metrics.correct_answers).toBe(2);
      expect(metrics.overall_accuracy).toBe(1.0);

      // Semantic recall pulled the prepared sessions into the agent prompt.
      const favouriteColourPrompt = agentPrompts.find(p => p.includes('What is my favorite color?'));
      expect(favouriteColourPrompt).toContain('My favorite color is blue');

      const runDir = join(outputDir, 'semantic-recall', (await readdir(join(outputDir, 'semantic-recall')))[0]!);
      const results = (await readFile(join(runDir, 'results.jsonl'), 'utf-8'))
        .trim()
        .split('\n')
        .map(l => JSON.parse(l));
      expect(results.map(r => r.question_id).sort()).toEqual(['test-q1', 'test-q2']);
      expect(results.every(r => r.hypothesis === 'Blue')).toBe(true);
      expect(existsSync(join(runDir, 'metrics.json'))).toBe(true);
    });

    it('only evaluates the requested subset', async () => {
      const metrics = await command.run({
        dataset: 'longmemeval_s',
        memoryConfig: 'semantic-recall',
        preparedDataDir,
        outputDir,
        subset: 1,
      });

      expect(metrics.total_questions).toBe(1);
    });

    it('answers from the observations prepare recorded for observational-memory configs', async () => {
      const prepare = new PrepareCommand();
      (prepare as any).baseDir = preparedDataDir;
      await prepare.run({ dataset: 'longmemeval_s', memoryConfig: 'observational-memory-shortcut' });
      agentPrompts.length = 0;

      const metrics = await command.run({
        dataset: 'longmemeval_s',
        memoryConfig: 'observational-memory-shortcut',
        preparedDataDir,
        outputDir,
      });

      expect(metrics.total_questions).toBe(2);
      const favouriteColourPrompt = agentPrompts.find(p => p.includes('What is my favorite color?'));
      expect(favouriteColourPrompt).toContain(OBSERVATION);
      expect(observerPrompts.join('')).toContain('My favorite color is blue');
      // Session ids such as `answer_…` would give the answer away, so the answering agent only sees hashes.
      expect(favouriteColourPrompt).toMatch(/<thread id=\\"[^"\\]+\\">/);
      expect(favouriteColourPrompt).not.toContain('session-1');
    });

    it('fails clearly when the config has not been prepared', async () => {
      await expect(
        command.run({
          dataset: 'longmemeval_s',
          memoryConfig: 'working-memory',
          preparedDataDir,
          outputDir,
        }),
      ).rejects.toThrow(/Prepared data not found/);
    });
  });
});
