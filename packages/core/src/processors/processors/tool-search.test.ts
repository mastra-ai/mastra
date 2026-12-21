import { describe, it, expect, beforeEach, vi } from 'vitest';

import { MessageList } from '../../agent/message-list';
import { RequestContext, MASTRA_THREAD_ID_KEY } from '../../request-context';
import { createTool } from '../../tools';
import type { Tool } from '../../tools';
import type { ProcessInputStepArgs } from '../index';
import { ToolSearchProcessor } from './tool-search';

// Helper to create mock tools
function createMockTool(id: string, description: string): Tool<any, any> {
  return createTool({
    id,
    description,
    execute: async () => ({ success: true, toolId: id }),
  });
}

// Helper to create ProcessInputStepArgs
function createMockArgs(
  threadId?: string,
  tools?: Record<string, Tool<any, any>>,
  activeTools?: string[],
): ProcessInputStepArgs {
  const requestContext = new RequestContext();
  if (threadId) {
    requestContext.set(MASTRA_THREAD_ID_KEY, threadId);
  }
  return {
    messageList: new MessageList({}),
    requestContext,
    tools,
    activeTools,
  };
}

// Run a step while recording its addSystem events, so tests can inspect every
// model-facing instruction alongside the tools the step returns.
async function collectStep(
  processor: ToolSearchProcessor,
  args: ProcessInputStepArgs,
): Promise<{ text: string; result: Awaited<ReturnType<ToolSearchProcessor['processInputStep']>> }> {
  const messageList = new MessageList({});
  messageList.startRecording();
  args.messageList = messageList;
  const result = await processor.processInputStep(args);
  const events = messageList.stopRecording();
  const text = events
    .filter(e => e.type === 'addSystem')
    .map(e => (typeof e.message?.content === 'string' ? e.message.content : ''))
    .join('\n');
  return { text, result };
}

async function collectSystemText(processor: ToolSearchProcessor, args: ProcessInputStepArgs): Promise<string> {
  const { text } = await collectStep(processor, args);
  return text;
}

describe('ToolSearchProcessor', () => {
  // Note: No beforeEach cleanup needed - each processor instance has its own isolated state

  describe('initialization', () => {
    it('should create processor with tools', () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
      });

      expect(processor.id).toBe('tool-search');
      expect(processor.name).toBe('Tool Search Processor');
    });

    it('should accept search configuration', () => {
      const processor = new ToolSearchProcessor({
        tools: {},
        search: { topK: 10, minScore: 0.5 },
      });

      expect(processor).toBeDefined();
    });
  });

  describe('explicit tool names (#28113)', () => {
    const definitions = {
      create_github_comment: 'Create a comment on a GitHub issue or pull request',
      update_github_comment: 'Update an existing comment on a GitHub issue or pull request',
      'review-task': 'Review a task and record the verdict',
      github_issue_write: 'Create or update a GitHub issue',
      add_comment_to_jira_issue: 'Add a comment to a Jira issue',
      edit_comment_on_jira_issue: 'Edit a comment on a Jira issue',
      list_github_pull_requests: 'List GitHub pull requests',
      get_task: 'Get a task by id',
      delete_github_comment: 'Delete a comment on a GitHub issue',
      list_github_comments: 'List comments on a GitHub issue or pull request',
      github_pull_request_review_write: 'Create or submit a GitHub pull request review comment',
      hide_github_comment: 'Hide a comment on a GitHub issue',
      react_to_github_comment: 'Add a reaction to a GitHub comment',
      resolve_jira_comment: 'Resolve a comment thread on a Jira issue',
    };
    const tools = Object.fromEntries(
      Object.entries(definitions).map(([id, description]) => [id, createMockTool(id, description)]),
    );
    const query = 'create_github_comment update_github_comment review-task';

    async function search(processor: ToolSearchProcessor, query: string) {
      const step = await processor.processInputStep(createMockArgs());
      const searchTool = step.tools?.search_tools;
      if (!searchTool?.execute) throw new Error('search_tools is unavailable');
      const result = await searchTool.execute({ query }, undefined);
      return result.results.map((result: { name: string }) => result.name);
    }

    it('returns all three named tools before generic matches in the mixed catalog', async () => {
      const processor = new ToolSearchProcessor({ tools, search: { topK: 5, minScore: 0 } });
      const names = await search(processor, query);
      expect(names).toHaveLength(5);
      expect(new Set(names.slice(0, 3))).toEqual(
        new Set(['create_github_comment', 'update_github_comment', 'review-task']),
      );
    });

    it('recovers a named tool below the raw BM25 candidate cutoff', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          ...Object.fromEntries(
            Array.from({ length: 12 }, (_, i) => [`candidate_${i}`, createMockTool(`candidate_${i}`, 'Review task')]),
          ),
          'review-task': createMockTool('review-task', `Review task ${'unrelated '.repeat(300)}`),
        },
        search: { topK: 1, minScore: 0 },
      });
      expect(await search(processor, 'review-task')).toEqual(['review-task']);
    });

    it('does not let repeated scoring tokens change keyword ranking', async () => {
      const processor = new ToolSearchProcessor({ tools, search: { topK: 14, minScore: 0 } });
      expect(await search(processor, 'github comment review task github comment github comment')).toEqual(
        await search(processor, 'github comment review task'),
      );
    });

    it.each(['"REVIEW-TASK", (create_github_comment)', '`review-task`; create_github_comment'])(
      'recognizes complete names surrounded by punctuation: %s',
      async query => {
        const processor = new ToolSearchProcessor({ tools, search: { topK: 2, minScore: 0 } });
        expect(new Set(await search(processor, query))).toEqual(new Set(['review-task', 'create_github_comment']));
      },
    );

    it.each(['prefix-review-task', 'review-task-suffix', 'prefix_review-task', 'review-task_suffix'])(
      'does not treat an ID within a longer identifier as exact: %s',
      async nearMatch => {
        const processor = new ToolSearchProcessor({
          tools: {
            'review-task': createMockTool('review-task', 'Review task'),
            other: createMockTool('other', 'Other'),
          },
          search: { topK: 1, minScore: 0 },
        });
        expect(await search(processor, `${nearMatch} other`)).toEqual(['other']);
      },
    );

    it('filters denied exact names and fills the result set with allowed tools', async () => {
      const processor = new ToolSearchProcessor({
        tools,
        search: { topK: 5, minScore: 0 },
        filter: ({ toolName }) => toolName !== 'review-task',
      });
      const names = await search(processor, query);
      expect(names).toHaveLength(5);
      expect(names).not.toContain('review-task');
      expect(new Set(names.slice(0, 2))).toEqual(new Set(['create_github_comment', 'update_github_comment']));
    });

    it('limits explicitly named tools to topK', async () => {
      const processor = new ToolSearchProcessor({ tools, search: { topK: 2, minScore: 0 } });
      const names = await search(processor, query);
      expect(names).toHaveLength(2);
      expect(names.every((name: string) => query.split(' ').includes(name))).toBe(true);
    });

    it('finds a complete short ID even when BM25 has no matching tokens', async () => {
      const processor = new ToolSearchProcessor({
        tools: { x: createMockTool('x', 'Execute operation') },
        search: { topK: 1, minScore: 0 },
      });
      expect(await search(processor, '"x"')).toEqual(['x']);
    });

    it('keeps the minimum-score threshold for exact names', async () => {
      const processor = new ToolSearchProcessor({ tools, search: { topK: 5, minScore: 1000 } });
      expect(await search(processor, query)).toEqual([]);
    });
  });

  describe('camelCase tool IDs (#31762)', () => {
    const description = 'Returns open PRs for a repository.';
    const ids = ['list_pull_requests', 'list-pull-requests', 'listPullRequests'];

    async function search(tools: Record<string, Tool<any, any>>, query: string) {
      const processor = new ToolSearchProcessor({ tools, search: { topK: 10, minScore: 0 } });
      const step = await processor.processInputStep(createMockArgs());
      const searchTool = step.tools?.search_tools;
      if (!searchTool?.execute) throw new Error('search_tools is unavailable');
      const result = await searchTool.execute({ query }, undefined);
      return result.results as Array<{ name: string; score: number }>;
    }

    const toolsFor = (toolIds: string[]) =>
      Object.fromEntries(toolIds.map(id => [id, createMockTool(id, description)]));

    it.each(['pull requests', 'list pull requests'])(
      'finds snake_case, kebab-case, and camelCase IDs with about the same score for %s',
      async query => {
        const results = await search(toolsFor(ids), query);
        expect(new Set(results.map(r => r.name))).toEqual(new Set(ids));
        // camelCase documents also keep the raw ID token, so length normalization differs slightly.
        const [first, ...rest] = results.map(r => r.score);
        for (const score of rest) expect(score).toBeCloseTo(first!, 1);
      },
    );

    it.each(ids)('returns %s first for an exact-ID query', async id => {
      const results = await search(toolsFor(ids), id);
      expect(results[0]?.name).toBe(id);
    });

    it('splits PascalCase IDs and acronyms into words', async () => {
      const results = await search(
        { GetHTTPResponse: createMockTool('GetHTTPResponse', description) },
        'http response',
      );
      expect(results.map(r => r.name)).toEqual(['GetHTTPResponse']);
    });

    it.each([
      ['listPRs', 'prs'],
      ['listURLs', 'urls'],
      ['getAPIsForUser', 'apis'],
    ])('keeps the plural acronym in %s whole', async (id, query) => {
      const results = await search({ [id]: createMockTool(id, 'Lists items.') }, query);
      expect(results.map(r => r.name)).toEqual([id]);
    });
  });

  describe('BM25 search functionality', () => {
    let processor: ToolSearchProcessor;

    beforeEach(() => {
      // Register a diverse set of tools
      processor = new ToolSearchProcessor({
        tools: {
          github_create_issue: createMockTool('github_create_issue', 'Create a new issue on GitHub'),
          github_create_pr: createMockTool('github_create_pr', 'Create a pull request on GitHub'),
          github_search_code: createMockTool('github_search_code', 'Search code in GitHub repositories'),
          linear_create_issue: createMockTool('linear_create_issue', 'Create a new issue in Linear'),
          weather_forecast: createMockTool('weather_forecast', 'Get weather forecast for a location'),
          send_email: createMockTool('send_email', 'Send an email message'),
          calendar_schedule: createMockTool('calendar_schedule', 'Schedule a calendar event'),
        },
      });
    });

    it('should find tools matching keyword', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      expect(searchTool).toBeDefined();

      const searchResult = await searchTool!.execute?.({ query: 'github' }, undefined);

      expect(searchResult.results.length).toBeGreaterThan(0);
      expect(
        searchResult.results.every(
          (r: any) => r.name.includes('github') || r.description.toLowerCase().includes('github'),
        ),
      ).toBe(true);
    });

    it('should find tools by description keywords', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: 'issue' }, undefined);

      expect(searchResult.results.length).toBe(2);
      const names = searchResult.results.map((r: any) => r.name);
      expect(names).toContain('github_create_issue');
      expect(names).toContain('linear_create_issue');
    });

    it('should boost exact name matches', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: 'weather' }, undefined);

      expect(searchResult.results.length).toBeGreaterThan(0);
      // weather_forecast should be first due to name match boost
      expect(searchResult.results[0].name).toBe('weather_forecast');
    });

    it('should return empty array for no matches', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: 'database' }, undefined);

      expect(searchResult.results).toEqual([]);
      expect(searchResult.message).toContain('No tools found');
    });

    it('should return empty array for empty query', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: '' }, undefined);

      expect(searchResult.results).toEqual([]);
    });

    it('should respect topK parameter', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          github_create_issue: createMockTool('github_create_issue', 'Create a new issue on GitHub'),
          github_create_pr: createMockTool('github_create_pr', 'Create a pull request on GitHub'),
          github_search_code: createMockTool('github_search_code', 'Search code in GitHub repositories'),
        },
        search: { topK: 2 },
      });

      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: 'github' }, undefined);

      expect(searchResult.results.length).toBeLessThanOrEqual(2);
    });

    it('should include relevance scores', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: 'github' }, undefined);

      expect(searchResult.results.length).toBeGreaterThan(0);
      searchResult.results.forEach((result: any) => {
        expect(typeof result.score).toBe('number');
        expect(result.score).toBeGreaterThan(0);
      });
    });

    it('should sort results by relevance score descending', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: 'create' }, undefined);

      for (let i = 1; i < searchResult.results.length; i++) {
        expect(searchResult.results[i - 1].score).toBeGreaterThanOrEqual(searchResult.results[i].score);
      }
    });

    it('should truncate long descriptions', async () => {
      const longDescription = 'A'.repeat(200);
      const processor = new ToolSearchProcessor({
        tools: {
          long_desc_tool: createMockTool('long_desc_tool', longDescription),
        },
      });

      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: 'long' }, undefined);

      expect(searchResult.results.length).toBeGreaterThan(0);
      expect(searchResult.results[0].description.length).toBeLessThanOrEqual(150);
    });

    it('should handle multi-word queries', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: 'create pull request' }, undefined);

      expect(searchResult.results.length).toBeGreaterThan(0);
      expect(searchResult.results[0].name).toBe('github_create_pr');
    });

    it('should be case insensitive', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const results1 = await searchTool!.execute?.({ query: 'GITHUB' }, undefined);
      const results2 = await searchTool!.execute?.({ query: 'github' }, undefined);

      expect(results1.results.map((r: any) => r.name)).toEqual(results2.results.map((r: any) => r.name));
    });

    it('should filter results by minScore', async () => {
      const processor1 = new ToolSearchProcessor({
        tools: {
          github_create_issue: createMockTool('github_create_issue', 'Create a new issue on GitHub'),
          github_create_pr: createMockTool('github_create_pr', 'Create a pull request on GitHub'),
          weather: createMockTool('weather', 'Get weather'),
        },
        search: { minScore: 0 },
      });

      const processor2 = new ToolSearchProcessor({
        tools: {
          github_create_issue: createMockTool('github_create_issue', 'Create a new issue on GitHub'),
          github_create_pr: createMockTool('github_create_pr', 'Create a pull request on GitHub'),
          weather: createMockTool('weather', 'Get weather'),
        },
        search: { minScore: 5 },
      });

      const args1 = createMockArgs('test-thread-1');
      const result1 = await processor1.processInputStep(args1);
      const searchTool1 = result1.tools?.search_tools;
      const allResults = await searchTool1!.execute?.({ query: 'a' }, undefined);

      const args2 = createMockArgs('test-thread-2');
      const result2 = await processor2.processInputStep(args2);
      const searchTool2 = result2.tools?.search_tools;
      const filteredResults = await searchTool2!.execute?.({ query: 'a' }, undefined);

      expect(filteredResults.results.length).toBeLessThanOrEqual(allResults.results.length);
      filteredResults.results.forEach((r: any) => {
        expect(r.score).toBeGreaterThan(5);
      });
    });

    it('should include helpful message with results', async () => {
      const args = createMockArgs('test-thread');
      const result = await processor.processInputStep(args);

      const searchTool = result.tools?.search_tools;
      const searchResult = await searchTool!.execute?.({ query: 'weather' }, undefined);

      expect(searchResult.message).toContain('Found');
      expect(searchResult.message).toContain('load_tool');
    });
  });

  describe('thread-scoped state management', () => {
    it('should track loaded tools per thread', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
      });

      const args1 = createMockArgs('thread-1');
      const result1 = await processor.processInputStep(args1);
      const loadTool1 = result1.tools?.load_tool;

      const args2 = createMockArgs('thread-2');
      const result2 = await processor.processInputStep(args2);
      const loadTool2 = result2.tools?.load_tool;

      // Load different tools in different threads
      await loadTool1!.execute?.({ toolName: 'weather' }, undefined);
      await loadTool2!.execute?.({ toolName: 'calendar' }, undefined);

      // Check that tools are isolated per thread
      const args1_next = createMockArgs('thread-1');
      const result1_next = await processor.processInputStep(args1_next);
      expect(result1_next.tools?.weather).toBeDefined();
      expect(result1_next.tools?.calendar).toBeUndefined();

      const args2_next = createMockArgs('thread-2');
      const result2_next = await processor.processInputStep(args2_next);
      expect(result2_next.tools?.weather).toBeUndefined();
      expect(result2_next.tools?.calendar).toBeDefined();
    });

    it('should persist loaded tools across multiple processInputStep calls', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
      });

      // First call: load weather
      const args1 = createMockArgs('thread-1');
      const result1 = await processor.processInputStep(args1);
      const loadTool = result1.tools?.load_tool;
      await loadTool!.execute?.({ toolName: 'weather' }, undefined);

      // Second call: should still have weather
      const args2 = createMockArgs('thread-1');
      const result2 = await processor.processInputStep(args2);
      expect(result2.tools?.weather).toBeDefined();

      // Third call: load calendar
      const loadTool2 = result2.tools?.load_tool;
      await loadTool2!.execute?.({ toolName: 'calendar' }, undefined);

      // Fourth call: should have both
      const args3 = createMockArgs('thread-1');
      const result3 = await processor.processInputStep(args3);
      expect(result3.tools?.weather).toBeDefined();
      expect(result3.tools?.calendar).toBeDefined();
    });

    it('shares loaded tools across anonymous (no-threadId) requests in the default in-memory store', async () => {
      // The default in-memory store keys anonymous requests under a shared
      // 'default' entry, preserving the original behavior. (The opt-in 'context'
      // store does not share anonymous state — see tool-search-stores.test.ts.)
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = createMockArgs(); // No threadId
      const result = await processor.processInputStep(args);
      await result.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      const args2 = createMockArgs(); // No threadId, shares the 'default' entry
      const result2 = await processor.processInputStep(args2);
      expect(result2.tools?.weather).toBeDefined();
    });

    it('clearState clears loaded tools for a thread in the default in-memory store', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args1 = createMockArgs('thread-1');
      const result1 = await processor.processInputStep(args1);
      await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      processor.clearState('thread-1');

      const args1_next = createMockArgs('thread-1');
      const result1_next = await processor.processInputStep(args1_next);
      expect(result1_next.tools?.weather).toBeUndefined();
    });

    it('clearAllState clears loaded tools for all threads in the default in-memory store', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args1 = createMockArgs('thread-1');
      const result1 = await processor.processInputStep(args1);
      await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      processor.clearAllState();

      const args1_next = createMockArgs('thread-1');
      const result1_next = await processor.processInputStep(args1_next);
      expect(result1_next.tools?.weather).toBeUndefined();
    });
  });

  describe('load_tool functionality', () => {
    it('should successfully load an existing tool', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      const loadResult = await loadTool!.execute?.({ toolName: 'weather' }, undefined);

      expect(loadResult.success).toBe(true);
      expect(loadResult.toolName).toBe('weather');
      expect(loadResult.message).toContain('loaded successfully');
      // The tool is offered at the next step of the same run, so the message must
      // not suggest waiting for the user's next message (issue #30217).
      expect(loadResult.message).toContain('You can call it now');
      expect(loadResult.message).not.toContain('next turn');
    });

    it('should return error for non-existent tool', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      const loadResult = await loadTool!.execute?.({ toolName: 'nonexistent' }, undefined);

      expect(loadResult.success).toBe(false);
      expect(loadResult.message).toContain('not found');
    });

    it('should suggest similar tool names', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather_forecast: createMockTool('weather_forecast', 'Get weather'),
          weather_current: createMockTool('weather_current', 'Current weather'),
        },
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      const loadResult = await loadTool!.execute?.({ toolName: 'weather' }, undefined);

      expect(loadResult.success).toBe(false);
      expect(loadResult.message).toContain('Did you mean');
    });

    it('should preserve key-only suggestions when filter is omitted', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather_tool_id', 'Get weather'),
        },
      });

      const args = createMockArgs('thread-suggestion-key');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      const loadResult = await loadTool!.execute?.({ toolName: 'weath' }, undefined);

      expect(loadResult.success).toBe(false);
      expect(loadResult.message).toContain('Did you mean: weather');
      expect(loadResult.message).not.toContain('weather_tool_id');
    });

    it('should preserve key-first load resolution when filter is omitted', async () => {
      const keyedTool = createMockTool('public_weather', 'Public weather');
      const idCollisionTool = createMockTool('weather', 'Private weather');
      const processor = new ToolSearchProcessor({
        tools: {
          weather: keyedTool,
          private_weather: idCollisionTool,
        },
      });

      const args1 = createMockArgs('thread-no-filter-key-id-collision');
      const result1 = await processor.processInputStep(args1);
      const loadResult = await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      expect(loadResult.success).toBe(true);

      const args2 = createMockArgs('thread-no-filter-key-id-collision');
      const result2 = await processor.processInputStep(args2);
      expect(result2.tools?.weather).toBe(keyedTool);
    });

    it('should indicate when tool is already loaded', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      // Load once
      await loadTool!.execute?.({ toolName: 'weather' }, undefined);

      // Load again
      const loadResult = await loadTool!.execute?.({ toolName: 'weather' }, undefined);

      expect(loadResult.success).toBe(true);
      expect(loadResult.message).toContain('already loaded');
    });

    it('should load tool by tool.id when not in keys', async () => {
      const weatherTool = createMockTool('weather_tool_id', 'Get weather');
      const processor = new ToolSearchProcessor({
        tools: {
          weather: weatherTool,
        },
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      // Load by tool.id
      const loadResult = await loadTool!.execute?.({ toolName: 'weather_tool_id' }, undefined);

      expect(loadResult.success).toBe(true);
    });

    it('should not duplicate tools', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      // Load multiple times
      await loadTool!.execute?.({ toolName: 'weather' }, undefined);
      await loadTool!.execute?.({ toolName: 'weather' }, undefined);
      await loadTool!.execute?.({ toolName: 'weather' }, undefined);

      // Should only appear once
      const args2 = createMockArgs('thread-1');
      const result2 = await processor.processInputStep(args2);
      const toolKeys = Object.keys(result2.tools || {}).filter(k => k === 'weather');
      expect(toolKeys.length).toBe(1);
    });

    it('should load multiple tools at once via toolNames array', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
          email: createMockTool('email', 'Send email'),
        },
      });

      const args = createMockArgs('thread-multi');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      const loadResult = await loadTool!.execute?.({ toolNames: ['weather', 'calendar'] }, undefined);

      expect(loadResult.success).toBe(true);
      expect(loadResult.loaded).toEqual(expect.arrayContaining(['weather', 'calendar']));
      expect(loadResult.loadedCount).toBe(2);
      expect(loadResult.notFound).toBeUndefined();
      expect(loadResult.alreadyLoaded).toBeUndefined();

      // Verify both are actually loaded
      const args2 = createMockArgs('thread-multi');
      const result2 = await processor.processInputStep(args2);
      expect(result2.tools?.weather).toBeDefined();
      expect(result2.tools?.calendar).toBeDefined();
      expect(result2.tools?.email).toBeUndefined();
    });

    it('should return clear error for empty toolNames array', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = createMockArgs('thread-empty');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      const loadResult = await loadTool!.execute?.({ toolNames: [] }, undefined);

      expect(loadResult.success).toBe(false);
      expect(loadResult.message).toBe('toolNames array must not be empty.');
    });

    it('should report not-found tools in multi-load response', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = createMockArgs('thread-multi');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      const loadResult = await loadTool!.execute?.({ toolNames: ['weather', 'nonexistent', 'calendar'] }, undefined);

      // Partial load (some found, some not): success=false since not all requested tools are available
      expect(loadResult.success).toBe(false);
      expect(loadResult.loaded).toEqual(['weather']);
      expect(loadResult.notFound).toEqual(['nonexistent', 'calendar']);
      expect(loadResult.loadedCount).toBe(1);
    });

    it('should report already-loaded tools in multi-load response', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
      });

      const args1 = createMockArgs('thread-multi');
      const result1 = await processor.processInputStep(args1);
      const loadTool1 = result1.tools?.load_tool;
      await loadTool1!.execute?.({ toolName: 'weather' }, undefined);

      // Try loading weather again alongside calendar
      const args2 = createMockArgs('thread-multi');
      const result2 = await processor.processInputStep(args2);
      const loadTool2 = result2.tools?.load_tool;

      const loadResult = await loadTool2!.execute?.({ toolNames: ['weather', 'calendar'] }, undefined);

      expect(loadResult.success).toBe(true);
      expect(loadResult.loaded).toEqual(['calendar']);
      expect(loadResult.alreadyLoaded).toEqual(['weather']);
      expect(loadResult.loadedCount).toBe(1);
      expect(loadResult.message).toContain('call them now');
      expect(loadResult.message).not.toContain('next turn');
    });

    it('should return success=true when all requested tools are already loaded', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
      });

      const args1 = createMockArgs('thread-multi');
      const result1 = await processor.processInputStep(args1);
      const loadTool1 = result1.tools?.load_tool;
      await loadTool1!.execute?.({ toolNames: ['weather', 'calendar'] }, undefined);

      // All already loaded — should be success even though nothing new was loaded
      const args2 = createMockArgs('thread-multi');
      const result2 = await processor.processInputStep(args2);
      const loadTool2 = result2.tools?.load_tool;

      const loadResult = await loadTool2!.execute?.({ toolNames: ['weather', 'calendar'] }, undefined);

      expect(loadResult.success).toBe(true);
      expect(loadResult.loaded).toBeUndefined();
      expect(loadResult.alreadyLoaded).toEqual(['weather', 'calendar']);
      expect(loadResult.notFound).toBeUndefined();
    });

    it('should merge and deduplicate when both toolName and toolNames are provided', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
      });

      const args = createMockArgs('thread-merge');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      // toolName 'weather' should be merged with toolNames ['calendar']
      const loadResult = await loadTool!.execute?.({ toolName: 'weather', toolNames: ['calendar'] }, undefined);

      expect(loadResult.success).toBe(true);
      // weather from toolName, calendar from toolNames — both deduplicated
      expect(loadResult.loaded).toEqual(expect.arrayContaining(['weather', 'calendar']));
      expect(loadResult.loadedCount).toBe(2);
    });

    it('should deduplicate duplicate names within toolNames array', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = createMockArgs('thread-dedup');
      const result = await processor.processInputStep(args);
      const loadTool = result.tools?.load_tool;

      // Duplicate 'weather' entries should only load once
      const loadResult = await loadTool!.execute?.({ toolNames: ['weather', 'weather'] }, undefined);

      expect(loadResult.success).toBe(true);
      expect(loadResult.loaded).toEqual(['weather']);
      expect(loadResult.loadedCount).toBe(1);
    });
  });

  describe('request-aware filtering', () => {
    it('should filter search results with filter', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather forecast'),
          weather_alerts: createMockTool('weather_alerts', 'Get weather alerts'),
        },
        filter: ({ toolName, phase }) => phase !== 'search' || toolName !== 'weather_alerts',
      });

      const args = createMockArgs('thread-filter-search');
      const result = await processor.processInputStep(args);
      const searchResult = await result.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);

      expect(searchResult.results.map((tool: any) => tool.name)).toEqual(['weather']);
    });

    it('should filter search results against the indexed tool id when keys collide with tool ids', async () => {
      const privateTool = createMockTool('weather', 'Private weather forecast');
      const publicTool = createMockTool('public_weather', 'Public weather forecast');
      const processor = new ToolSearchProcessor({
        tools: {
          private_weather: privateTool,
          weather: publicTool,
        },
        filter: ({ toolName }) => toolName !== 'weather',
      });

      const args = createMockArgs('thread-filter-key-id-collision');
      const result = await processor.processInputStep(args);
      const searchResult = await result.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);

      expect(searchResult.results.map((tool: any) => tool.name)).toEqual(['public_weather']);
    });

    it('should support async filter hooks', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather forecast'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
        filter: async ({ toolName, phase }) => {
          await Promise.resolve();
          return phase !== 'search' || toolName !== 'calendar';
        },
      });

      const args = createMockArgs('thread-async-filter');
      const result = await processor.processInputStep(args);
      const searchResult = await result.tools?.search_tools!.execute?.({ query: 'calendar' }, undefined);

      expect(searchResult.results).toEqual([]);
    });

    it('should block loading disallowed tools', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
        filter: ({ phase }) => phase !== 'load',
      });

      const args1 = createMockArgs('thread-load-filter');
      const result1 = await processor.processInputStep(args1);
      const loadResult = await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      expect(loadResult.success).toBe(false);
      expect(loadResult.toolName).toBe('weather');

      const args2 = createMockArgs('thread-load-filter');
      const result2 = await processor.processInputStep(args2);
      expect(result2.tools?.weather).toBeUndefined();
    });

    it('should filter load requests against the resolved tool id when keys collide with tool ids', async () => {
      const privateTool = createMockTool('weather', 'Private weather forecast');
      const publicTool = createMockTool('public_weather', 'Public weather forecast');
      const processor = new ToolSearchProcessor({
        tools: {
          private_weather: privateTool,
          weather: publicTool,
        },
        filter: ({ toolName }) => toolName !== 'weather',
      });

      const args1 = createMockArgs('thread-load-key-id-collision');
      const result1 = await processor.processInputStep(args1);
      const loadResult = await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      expect(loadResult.success).toBe(false);

      const args2 = createMockArgs('thread-load-key-id-collision');
      const result2 = await processor.processInputStep(args2);
      expect(result2.tools?.weather).toBeUndefined();
    });

    it('should not leak disallowed tools in load suggestions', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          premium_weather: createMockTool('premium_weather', 'Premium weather'),
          public_weather: createMockTool('public_weather', 'Public weather'),
        },
        filter: ({ toolName }) => toolName !== 'premium_weather',
      });

      const args = createMockArgs('thread-filter-suggestions');
      const result = await processor.processInputStep(args);
      const loadResult = await result.tools?.load_tool!.execute?.({ toolName: 'premium' }, undefined);

      expect(loadResult.success).toBe(false);
      expect(loadResult.message).not.toContain('premium_weather');
    });

    it('should not suggest filtered key aliases that resolve to disallowed tool ids', async () => {
      const privateTool = createMockTool('weather', 'Private weather forecast');
      const publicTool = createMockTool('public_weather', 'Public weather forecast');
      const processor = new ToolSearchProcessor({
        tools: {
          private_weather: privateTool,
          weather: publicTool,
        },
        filter: ({ toolName }) => toolName !== 'weather',
      });

      const args = createMockArgs('thread-filter-suggestions-key-id-collision');
      const result = await processor.processInputStep(args);
      const loadResult = await result.tools?.load_tool!.execute?.({ toolName: 'weath' }, undefined);

      expect(loadResult.success).toBe(false);
      expect(loadResult.message).not.toContain('Did you mean: weather');
    });

    it('should fill search results from lower-ranked allowed matches', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          premium_a: createMockTool('premium_a', 'Shared capability'),
          premium_b: createMockTool('premium_b', 'Shared capability'),
          premium_c: createMockTool('premium_c', 'Shared capability'),
          premium_d: createMockTool('premium_d', 'Shared capability'),
          public_a: createMockTool('public_a', 'Shared capability'),
          public_b: createMockTool('public_b', 'Shared capability'),
        },
        search: { topK: 2 },
        filter: ({ toolName, phase }) => phase !== 'search' || toolName.startsWith('public_'),
      });

      const args = createMockArgs('thread-filter-fill');
      const result = await processor.processInputStep(args);
      const searchResult = await result.tools?.search_tools!.execute?.({ query: 'shared' }, undefined);

      expect(searchResult.results.map((tool: any) => tool.name)).toEqual(['public_a', 'public_b']);
    });

    it('should pass resolved tool id, tool, request context, and phase to filter', async () => {
      const calls: Array<{ toolName: string; tool: Tool<any, any>; requestContext?: RequestContext; phase: string }> =
        [];
      const weatherTool = createMockTool('weather_tool_id', 'Get weather');
      const processor = new ToolSearchProcessor({
        tools: {
          weather: weatherTool,
        },
        filter: args => {
          calls.push(args);
          return true;
        },
      });

      const args1 = createMockArgs('thread-filter-args');
      args1.requestContext?.set('plan', 'pro');
      const result1 = await processor.processInputStep(args1);
      await result1.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      const args2 = createMockArgs('thread-filter-args');
      args2.requestContext?.set('plan', 'pro');
      await processor.processInputStep(args2);

      expect(calls.map(call => call.phase)).toEqual(['search', 'load', 'active']);
      expect(calls.every(call => call.toolName === 'weather_tool_id')).toBe(true);
      expect(calls.every(call => call.tool === weatherTool)).toBe(true);
      expect(calls.every(call => call.requestContext?.get('plan') === 'pro')).toBe(true);
    });

    it('should fail closed when filter throws', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
        filter: () => {
          throw new Error('policy unavailable');
        },
      });

      const args = createMockArgs('thread-filter-throws');
      const result = await processor.processInputStep(args);
      const searchResult = await result.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      const loadResult = await result.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      expect(searchResult.results).toEqual([]);
      expect(loadResult.success).toBe(false);
    });

    it('should filter active loaded tools per request without clearing thread state', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
        filter: ({ phase, requestContext }) => {
          if (phase !== 'active') return true;
          return requestContext?.get('allowWeather') === true;
        },
      });

      const args1 = createMockArgs('thread-active-filter');
      args1.requestContext?.set('allowWeather', true);
      const result1 = await processor.processInputStep(args1);
      await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      const disallowedArgs = createMockArgs('thread-active-filter');
      disallowedArgs.requestContext?.set('allowWeather', false);
      const disallowedResult = await processor.processInputStep(disallowedArgs);
      expect(disallowedResult.tools?.weather).toBeUndefined();

      const allowedArgs = createMockArgs('thread-active-filter');
      allowedArgs.requestContext?.set('allowWeather', true);
      const allowedResult = await processor.processInputStep(allowedArgs);
      expect(allowedResult.tools?.weather).toBeDefined();
    });

    it('should preserve existing tools passed to processInputStep when filter is provided', async () => {
      const existingTool = createMockTool('weather', 'Existing weather tool');
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Dynamic weather tool'),
        },
        filter: () => false,
      });

      const args = createMockArgs('thread-existing-filter', { weather: existingTool });
      const result = await processor.processInputStep(args);

      expect(result.tools?.weather).toBe(existingTool);
    });

    it('should keep existing behavior when filter is omitted', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args1 = createMockArgs('thread-no-filter');
      const result1 = await processor.processInputStep(args1);
      const searchResult = await result1.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      const loadResult = await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      expect(searchResult.results[0].name).toBe('weather');
      expect(loadResult.success).toBe(true);

      const args2 = createMockArgs('thread-no-filter');
      const result2 = await processor.processInputStep(args2);
      expect(result2.tools?.weather).toBeDefined();
    });
  });

  describe('processInputStep integration', () => {
    it('should return meta-tools (search_tools and load_tool)', async () => {
      const processor = new ToolSearchProcessor({
        tools: {},
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);

      expect(result.tools?.search_tools).toBeDefined();
      expect(result.tools?.load_tool).toBeDefined();
    });

    it('should preserve existing tools passed to agent', async () => {
      const processor = new ToolSearchProcessor({
        tools: {},
      });

      const existingTool = createMockTool('existing', 'Existing tool');
      const args = createMockArgs('thread-1', { existing: existingTool });
      const result = await processor.processInputStep(args);

      expect(result.tools?.existing).toBeDefined();
      expect(result.tools?.existing).toBe(existingTool);
    });

    it('should merge meta-tools, existing tools, and loaded tools', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const existingTool = createMockTool('existing', 'Existing tool');

      // First call: load weather
      const args1 = createMockArgs('thread-1', { existing: existingTool });
      const result1 = await processor.processInputStep(args1);
      await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      // Second call: should have all three types
      const args2 = createMockArgs('thread-1', { existing: existingTool });
      const result2 = await processor.processInputStep(args2);

      expect(result2.tools?.search_tools).toBeDefined(); // Meta-tool
      expect(result2.tools?.load_tool).toBeDefined(); // Meta-tool
      expect(result2.tools?.existing).toBeDefined(); // Existing tool
      expect(result2.tools?.weather).toBeDefined(); // Loaded tool
    });

    it('should call addSystem to explain meta-tools', async () => {
      const processor = new ToolSearchProcessor({
        tools: {},
      });

      const messageList = new MessageList({});
      // Start recording to capture addSystem calls
      messageList.startRecording();

      const args = createMockArgs('thread-1');
      args.messageList = messageList;

      await processor.processInputStep(args);

      // Check that addSystem was called
      const events = messageList.stopRecording();
      const systemEvents = events.filter(e => e.type === 'addSystem');
      expect(systemEvents.length).toBeGreaterThan(0);

      // Check that the system message mentions search_tools
      const hasSearchTools = systemEvents.some(e => {
        const content = e.message?.content;
        if (typeof content === 'string') {
          return content.includes('search_tools');
        }
        return false;
      });
      expect(hasSearchTools).toBe(true);
    });

    it('should not have duplicate tools in returned object', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      // Create a scenario where we might have duplicates
      const existingWeatherTool = createMockTool('weather', 'Different weather tool');
      const args1 = createMockArgs('thread-1', { weather: existingWeatherTool });
      const result1 = await processor.processInputStep(args1);
      await result1.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      // Second call with same existing tool
      const args2 = createMockArgs('thread-1', { weather: existingWeatherTool });
      const result2 = await processor.processInputStep(args2);

      // Count how many 'weather' keys exist
      const weatherKeys = Object.keys(result2.tools || {}).filter(k => k === 'weather');
      expect(weatherKeys.length).toBe(1);
    });
  });

  describe('full workflow', () => {
    it('should support complete search -> load -> use flow', async () => {
      const weatherTool = createMockTool('weather_forecast', 'Get weather forecast for any location');
      const calendarTool = createMockTool('calendar_schedule', 'Schedule calendar events');

      const processor = new ToolSearchProcessor({
        tools: {
          weather_forecast: weatherTool,
          calendar_schedule: calendarTool,
        },
      });

      const threadId = 'workflow-thread';

      // Step 1: Search for weather tools
      const args1 = createMockArgs(threadId);
      const result1 = await processor.processInputStep(args1);
      const searchResult = await result1.tools?.search_tools!.execute?.({ query: 'weather forecast' }, undefined);

      expect(searchResult.results.length).toBeGreaterThan(0);
      expect(searchResult.results[0].name).toBe('weather_forecast');

      // Step 2: Load the found tool
      const loadResult = await result1.tools?.load_tool!.execute?.({ toolName: 'weather_forecast' }, undefined);
      expect(loadResult.success).toBe(true);

      // Step 3: The loaded tool is available in the same run, at the next step.
      const args2 = createMockArgs(threadId);
      const result2 = await processor.processInputStep(args2);
      expect(result2.tools?.weather_forecast).toBeDefined();
      expect(result2.tools?.weather_forecast?.id).toBe('weather_forecast');

      // Step 4: Execute the loaded tool
      const toolResult = await result2.tools?.weather_forecast!.execute?.({}, undefined);
      expect(toolResult.success).toBe(true);
      expect(toolResult.toolId).toBe('weather_forecast');
    });

    it('should support multi-turn conversation with tool discovery', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          github_create_issue: createMockTool('github_create_issue', 'Create a GitHub issue'),
          github_create_pr: createMockTool('github_create_pr', 'Create a pull request'),
          linear_create_issue: createMockTool('linear_create_issue', 'Create a Linear issue'),
        },
      });

      const threadId = 'conversation-thread';

      // Turn 1: Search for GitHub tools
      const args1 = createMockArgs(threadId);
      const result1 = await processor.processInputStep(args1);
      const searchResult1 = await result1.tools?.search_tools!.execute?.({ query: 'github' }, undefined);
      expect(searchResult1.results.length).toBe(2);

      // Turn 2: Load github_create_issue
      const args2 = createMockArgs(threadId);
      const result2 = await processor.processInputStep(args2);
      await result2.tools?.load_tool!.execute?.({ toolName: 'github_create_issue' }, undefined);

      // Turn 3: Use loaded tool and search for more
      const args3 = createMockArgs(threadId);
      const result3 = await processor.processInputStep(args3);
      expect(result3.tools?.github_create_issue).toBeDefined();
      const searchResult3 = await result3.tools?.search_tools!.execute?.({ query: 'linear' }, undefined);
      expect(searchResult3.results.length).toBe(1);

      // Turn 4: Load linear tool - should have both now
      const args4 = createMockArgs(threadId);
      const result4 = await processor.processInputStep(args4);
      await result4.tools?.load_tool!.execute?.({ toolName: 'linear_create_issue' }, undefined);

      // Turn 5: Both tools available
      const args5 = createMockArgs(threadId);
      const result5 = await processor.processInputStep(args5);
      expect(result5.tools?.github_create_issue).toBeDefined();
      expect(result5.tools?.linear_create_issue).toBeDefined();
    });
  });

  describe('in-memory TTL / state-stats API (default store)', () => {
    it('evicts stale thread state via the ttl option', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
        ttl: 50,
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);
      await result.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      // Wait past the TTL, then trigger cleanup. The thread's state is evicted.
      await new Promise(r => setTimeout(r, 80));
      const cleaned = processor.cleanupNow();
      expect(cleaned).toBeGreaterThanOrEqual(1);

      const next = await processor.processInputStep(createMockArgs('thread-1'));
      expect(next.tools?.weather).toBeUndefined();
    });

    it('getStateStats reports loaded-thread counts for the in-memory store', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);
      await result.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      const stats = processor.getStateStats();
      expect(stats.threadCount).toBe(1);
      expect(stats.oldestAccessTime).not.toBeNull();
    });

    it('cleanupNow returns 0 when nothing is stale', () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      expect(processor.cleanupNow()).toBe(0);
    });

    it('getStateStats and cleanupNow are inert for opt-in stores', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
        storage: 'context',
      });

      const args = createMockArgs('thread-1');
      const result = await processor.processInputStep(args);
      await result.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      expect(processor.getStateStats().threadCount).toBe(0);
      expect(processor.cleanupNow()).toBe(0);
    });
  });

  describe('thread ID resolution from memory context', () => {
    // HTTP calls pass the thread via memory options; the agent records the
    // resolved thread under the 'MastraMemory' request-context key rather than
    // the reserved mastra__threadId key. The processor must fall back to it.
    function argsWithMemoryContext(threadId: string): ProcessInputStepArgs {
      const requestContext = new RequestContext();
      requestContext.set('MastraMemory', { thread: { id: threadId } });
      return {
        messageList: new MessageList({}),
        requestContext,
      };
    }

    it("'context' storage keeps load_tool state when the thread only exists in the memory context", async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
        storage: 'context',
      });

      const args = argsWithMemoryContext('http-thread');
      const result = await processor.processInputStep(args);
      expect(result.tools?.weather).toBeUndefined();

      const loadResult = await result.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);
      expect(loadResult.success).toBe(true);

      // Next step in the same process: the supplemental set keyed by the
      // memory-context thread ID bridges until the messages catch up.
      const nextResult = await processor.processInputStep(argsWithMemoryContext('http-thread'));
      expect(nextResult.tools?.weather).toBeDefined();
    });

    it('prefers the reserved mastra__threadId key over the memory context', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
      });

      const args = argsWithMemoryContext('memory-thread');
      args.requestContext!.set(MASTRA_THREAD_ID_KEY, 'override-thread');
      const result = await processor.processInputStep(args);
      await result.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      // Loaded state lives under the override thread, not the memory thread.
      const overrideResult = await processor.processInputStep(createMockArgs('override-thread'));
      expect(overrideResult.tools?.weather).toBeDefined();
      const memoryResult = await processor.processInputStep(createMockArgs('memory-thread'));
      expect(memoryResult.tools?.weather).toBeUndefined();
    });
  });

  describe('cache-friendliness (prefix stability)', () => {
    // Build step args carrying conversation messages with the given load_tool
    // results, plus a real thread ID — used to drive 'context' mode de-loading.
    function argsWithLoadedMessages(threadId: string, loadedNames: string[][]): ProcessInputStepArgs {
      const base = createMockArgs(threadId);
      return {
        ...base,
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            content: {
              format: 2,
              parts: loadedNames.map((loaded, i) => ({
                type: 'tool-invocation' as const,
                toolInvocation: {
                  state: 'result' as const,
                  toolCallId: `call-${i}`,
                  toolName: 'load_tool',
                  args: {},
                  result: { loaded },
                },
              })),
            },
          },
        ],
      } as unknown as ProcessInputStepArgs;
    }

    function argsWithSearchResult(threadId: string, result: unknown): ProcessInputStepArgs {
      return {
        ...createMockArgs(threadId),
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            content: {
              format: 2,
              parts: [
                {
                  type: 'tool-invocation' as const,
                  toolInvocation: {
                    state: 'result' as const,
                    toolCallId: 'call-0',
                    toolName: 'search_tools',
                    args: {},
                    result,
                  },
                },
              ],
            },
          },
        ],
      } as unknown as ProcessInputStepArgs;
    }

    it("'context' mode: search_tools hits do not load tools when autoLoad is false", async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
        storage: 'context',
      });

      const first = await processor.processInputStep(createMockArgs('thread-search'));
      const searchResult = await first.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      expect(searchResult.results.map((r: { name: string }) => r.name)).toContain('weather');
      expect(searchResult.loaded).toBeUndefined();

      const next = await processor.processInputStep(argsWithSearchResult('thread-search', searchResult));
      expect(Object.keys(next.tools ?? {})).toEqual(['search_tools', 'load_tool']);
    });

    it("'context' mode: autoLoad search_tools results load their hits from messages alone", async () => {
      const tools = { weather: createMockTool('weather', 'Get weather') };
      const searcher = new ToolSearchProcessor({ tools, storage: 'context', search: { autoLoad: true } });
      const first = await searcher.processInputStep(createMockArgs('thread-auto'));
      const searchResult = await first.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      expect(searchResult.loaded).toEqual(['weather']);

      // A fresh processor has no same-process state, so activation comes from the messages.
      const fresh = new ToolSearchProcessor({ tools, storage: 'context', search: { autoLoad: true } });
      const next = await fresh.processInputStep(argsWithSearchResult('thread-auto', searchResult));
      expect(next.tools?.weather).toBeDefined();
    });

    it('loads are append-only: the cached prefix keeps its order as tools are loaded', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
      });

      // Baseline: prefix is meta-tools then static tools (static tools are
      // excluded from the active set until loaded, leaving only the meta-tools).
      const result0 = await processor.processInputStep(createMockArgs('thread-1'));
      const prefix0 = Object.keys(result0.tools ?? {});
      expect(prefix0).toEqual(['search_tools', 'load_tool']);

      // Load weather, then calendar.
      await result0.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);
      const result1 = await processor.processInputStep(createMockArgs('thread-1'));
      const keys1 = Object.keys(result1.tools ?? {});

      await result1.tools?.load_tool!.execute?.({ toolName: 'calendar' }, undefined);
      const result2 = await processor.processInputStep(createMockArgs('thread-1'));
      const keys2 = Object.keys(result2.tools ?? {});

      // The meta-tool prefix never moves — it stays at the front in every step.
      expect(keys1.slice(0, 2)).toEqual(['search_tools', 'load_tool']);
      expect(keys2.slice(0, 2)).toEqual(['search_tools', 'load_tool']);

      // Loaded tools are appended after the prefix. Loading calendar does not
      // reorder the already-loaded weather: weather keeps its earlier position.
      expect(keys1).toContain('weather');
      expect(keys2.indexOf('weather')).toBeLessThan(keys2.indexOf('calendar'));

      // The step-1 key sequence is a prefix of the step-2 key sequence — proving
      // the loaded set only ever grows by appending (no insertion/reorder).
      expect(keys2.slice(0, keys1.length)).toEqual(keys1);
    });

    it("'context' mode: a tool de-loads only when its discovery result leaves the messages", async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
        storage: 'context',
      });

      // While the load_tool result naming weather is present in the messages,
      // weather is active.
      const withWeather = await processor.processInputStep(argsWithLoadedMessages('thread-ctx', [['weather']]));
      expect(withWeather.tools?.weather).toBeDefined();

      // Remove the discovery result from the messages (e.g. it scrolled out of
      // the window). weather de-loads on the very next step.
      const withoutWeather = await processor.processInputStep(argsWithLoadedMessages('thread-ctx', []));
      expect(withoutWeather.tools?.weather).toBeUndefined();
    });

    it("'context' mode: resume rebuild derives loaded tools from persisted thread messages", async () => {
      const tools = {
        weather: createMockTool('weather', 'Get weather'),
        calendar: createMockTool('calendar', 'Manage calendar'),
      };
      // A fresh processor models a restart or another instance: no same-process state.
      const processor = new ToolSearchProcessor({ tools, storage: 'context' });
      const { requestContext, messages } = argsWithLoadedMessages('thread-resume', [['weather']]);

      const withoutMessages = await processor.getLoadedToolsForRequestContext({ requestContext });
      expect(Object.keys(withoutMessages)).toEqual([]);

      const getMessages = vi.fn(async () => messages);
      const rebuilt = await processor.getLoadedToolsForRequestContext({ requestContext, getMessages });
      expect(Object.keys(rebuilt)).toEqual(['weather']);
      expect(getMessages).toHaveBeenCalledTimes(1);
    });

    it("'in-memory' mode: resume rebuild does not load thread messages", async () => {
      const processor = new ToolSearchProcessor({ tools: { weather: createMockTool('weather', 'Get weather') } });
      const getMessages = vi.fn(async () => []);
      await processor.getLoadedToolsForRequestContext({
        requestContext: createMockArgs('thread-mem').requestContext,
        getMessages,
      });
      expect(getMessages).not.toHaveBeenCalled();
    });

    it("'context' mode: an unload shrinks the active tool set (the change that moves the cache prefix)", async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
        storage: 'context',
      });

      // Both tools loaded -> active set is meta-tools + both loaded tools.
      const loaded = await processor.processInputStep(
        argsWithLoadedMessages('thread-ctx', [['weather'], ['calendar']]),
      );
      const loadedKeys = Object.keys(loaded.tools ?? {});
      expect(loadedKeys).toEqual(['search_tools', 'load_tool', 'weather', 'calendar']);

      // Drop weather's discovery result from the messages (keep calendar's). The
      // active tool set shrinks: weather leaves, the meta-tool prefix is untouched.
      // This is precisely the change a prompt-caching provider sees as a different
      // tool-definition prefix on the next turn -> a cache write instead of a hit.
      const afterUnload = await processor.processInputStep(argsWithLoadedMessages('thread-ctx', [['calendar']]));
      const afterKeys = Object.keys(afterUnload.tools ?? {});
      expect(afterKeys).toEqual(['search_tools', 'load_tool', 'calendar']);

      // Meta-tool prefix unchanged; only the loaded tail shrank.
      expect(afterKeys.slice(0, 2)).toEqual(['search_tools', 'load_tool']);
      expect(afterUnload.tools?.weather).toBeUndefined();
      expect(afterUnload.tools?.calendar).toBeDefined();
    });
  });

  describe('autoLoad mode', () => {
    function createAutoLoadProcessor(topK = 5) {
      return new ToolSearchProcessor({
        tools: {
          weather_forecast: createMockTool('weather_forecast', 'Get weather forecast for a location'),
          weather_current: createMockTool('weather_current', 'Get current weather conditions'),
          send_email: createMockTool('send_email', 'Send an email message'),
          github_create_issue: createMockTool('github_create_issue', 'Create a new issue on GitHub'),
        },
        search: { autoLoad: true, topK },
      });
    }

    it('should not expose the load_tool meta-tool', async () => {
      const processor = createAutoLoadProcessor();
      const result = await processor.processInputStep(createMockArgs('thread-1'));

      expect(result.tools?.search_tools).toBeDefined();
      expect(result.tools?.load_tool).toBeUndefined();
    });

    it('should still expose load_tool in default (two-turn) mode', async () => {
      const processor = new ToolSearchProcessor({
        tools: { weather_forecast: createMockTool('weather_forecast', 'Get weather') },
      });
      const result = await processor.processInputStep(createMockArgs('thread-default'));

      expect(result.tools?.search_tools).toBeDefined();
      expect(result.tools?.load_tool).toBeDefined();
    });

    it('should activate matching tools as a side effect of search_tools', async () => {
      const processor = createAutoLoadProcessor();
      const result = await processor.processInputStep(createMockArgs('thread-1'));

      const searchResult = await result.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);

      expect(searchResult.results.length).toBeGreaterThan(0);
      expect(searchResult.message).toContain('loaded');
      expect(searchResult.message).toContain('Call them now');
      expect(searchResult.message).not.toContain('next turn');

      // After searching, the matched tools should be active on the next step.
      const next = await processor.processInputStep(createMockArgs('thread-1'));
      for (const r of searchResult.results) {
        expect(next.tools?.[r.name]).toBeDefined();
      }
    });

    it('should keep activated tools scoped to their thread', async () => {
      const processor = createAutoLoadProcessor();

      const resultA = await processor.processInputStep(createMockArgs('thread-A'));
      const searchA = await resultA.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      expect(searchA.results.length).toBeGreaterThan(0);

      // A different thread should not see thread-A's activated tools.
      const resultB = await processor.processInputStep(createMockArgs('thread-B'));
      for (const r of searchA.results) {
        expect(resultB.tools?.[r.name]).toBeUndefined();
      }
    });

    it('should keep the cacheable prefix stable: meta-tool first, activated tools appended last', async () => {
      const processor = createAutoLoadProcessor();

      // Activate a tool, then inspect the merged tool order on the following step.
      const first = await processor.processInputStep(createMockArgs('thread-cache'));
      await first.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);

      const next = await processor.processInputStep(
        createMockArgs('thread-cache', { existing_tool: createMockTool('existing_tool', 'Always available') }),
      );

      const keys = Object.keys(next.tools ?? {});
      // search_tools stays first (stable prefix anchor).
      expect(keys[0]).toBe('search_tools');
      // load_tool is never injected in this mode.
      expect(keys).not.toContain('load_tool');
      // The always-available tool precedes the dynamically activated ones (appended last).
      const existingIdx = keys.indexOf('existing_tool');
      const activatedIdx = keys.indexOf('weather_forecast');
      expect(existingIdx).toBeGreaterThanOrEqual(0);
      expect(activatedIdx).toBeGreaterThan(existingIdx);
    });

    it('should report when matches were already loaded on a repeat search', async () => {
      const processor = createAutoLoadProcessor();
      const result = await processor.processInputStep(createMockArgs('thread-repeat'));

      const first = await result.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      expect(first.message).toContain('loaded');

      const second = await result.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      expect(second.message).toContain('already loaded');
    });

    it('should return an empty result without activating anything when nothing matches', async () => {
      const processor = createAutoLoadProcessor();
      const result = await processor.processInputStep(createMockArgs('thread-empty'));

      const searchResult = await result.tools?.search_tools!.execute?.(
        { query: 'zzz_nonexistent_capability' },
        undefined,
      );

      expect(searchResult.results).toEqual([]);
      expect(searchResult.message).toContain('No tools found');

      const next = await processor.processInputStep(createMockArgs('thread-empty'));
      // Only the meta-tool should be present; nothing got activated.
      expect(Object.keys(next.tools ?? {})).toEqual(['search_tools']);
    });

    it('activates tools across in-memory and context storage modes', async () => {
      for (const storage of ['in-memory', 'context'] as const) {
        const processor = new ToolSearchProcessor({
          tools: {
            weather_forecast: createMockTool('weather_forecast', 'Get weather forecast for a location'),
          },
          search: { autoLoad: true },
          storage,
        });

        const result = await processor.processInputStep(createMockArgs('thread-auto'));
        expect(result.tools?.load_tool).toBeUndefined();

        const searchResult = await result.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
        expect(searchResult.results.length).toBeGreaterThan(0);

        const next = await processor.processInputStep(createMockArgs('thread-auto'));
        expect(next.tools?.weather_forecast).toBeDefined();
      }
    });
  });

  describe('system instruction wording', () => {
    it('tells the model in autoLoad mode to call the matched tools directly, with no "next turn" delay', async () => {
      const processor = new ToolSearchProcessor({
        tools: { weather: createMockTool('weather', 'Get weather') },
        search: { autoLoad: true },
      });

      const instruction = await collectSystemText(processor, createMockArgs('thread-instructions'));

      expect(instruction).toContain('call the tool directly');
      expect(instruction).not.toContain('next turn');
    });

    it('never promises a "next turn" delay in default mode either', async () => {
      const processor = new ToolSearchProcessor({
        tools: { weather: createMockTool('weather', 'Get weather') },
      });

      const instruction = await collectSystemText(processor, createMockArgs('thread-instructions'));

      expect(instruction).toContain('search_tools');
      expect(instruction).not.toContain('next turn');
    });
  });

  describe('activeTools gating', () => {
    const definitions: Record<string, Tool<any, any>> = {
      weather: createMockTool('weather', 'Get weather'),
      calendar: createMockTool('calendar', 'Manage calendar'),
    };

    // Manual mode: the model must only learn about the meta-tools it can call.
    // `injectCatalog: true` exercises the catalog path, which must also agree
    // with the meta-tool set (catalog only makes sense when load_tool exists).
    const manualMatrix: Array<{
      label: string;
      activeTools?: string[];
      expectSearch: boolean;
      expectLoad: boolean;
      expectCatalog: boolean;
    }> = [
      {
        label: 'unrestricted (undefined)',
        activeTools: undefined,
        expectSearch: true,
        expectLoad: true,
        expectCatalog: true,
      },
      {
        label: 'both allowed',
        activeTools: ['search_tools', 'load_tool'],
        expectSearch: true,
        expectLoad: true,
        expectCatalog: true,
      },
      {
        label: 'search only',
        activeTools: ['search_tools'],
        expectSearch: true,
        expectLoad: false,
        expectCatalog: false,
      },
      { label: 'load only', activeTools: ['load_tool'], expectSearch: false, expectLoad: true, expectCatalog: true },
      {
        label: 'neither (other tool allowed)',
        activeTools: ['weather'],
        expectSearch: false,
        expectLoad: false,
        expectCatalog: false,
      },
      {
        label: 'neither (empty allowlist)',
        activeTools: [],
        expectSearch: false,
        expectLoad: false,
        expectCatalog: false,
      },
    ];

    it.each(manualMatrix)(
      'manual mode exposes only the allowed meta-tools and text: $label',
      async ({ activeTools, expectSearch, expectLoad, expectCatalog }) => {
        const processor = new ToolSearchProcessor({ tools: definitions, injectCatalog: true });
        const { text, result } = await collectStep(processor, createMockArgs('thread-manual', undefined, activeTools));

        expect(result.tools?.search_tools != null).toBe(expectSearch);
        expect(result.tools?.load_tool != null).toBe(expectLoad);
        // Every model-facing instruction must match the exposed meta-tools.
        expect(text.includes('search_tools')).toBe(expectSearch);
        expect(text.includes('load_tool')).toBe(expectLoad);
        expect(text.includes('Available tools:')).toBe(expectCatalog);
      },
    );

    // Auto-load mode never exposes load_tool, so the only question is whether
    // the search contract survives the caller's allowlist.
    const autoMatrix: Array<{ label: string; activeTools?: string[]; expectSearch: boolean }> = [
      { label: 'unrestricted (undefined)', activeTools: undefined, expectSearch: true },
      { label: 'search allowed', activeTools: ['search_tools'], expectSearch: true },
      { label: 'search excluded', activeTools: ['load_tool'], expectSearch: false },
      { label: 'empty allowlist', activeTools: [], expectSearch: false },
    ];

    it.each(autoMatrix)('auto-load keeps a search-only contract: $label', async ({ activeTools, expectSearch }) => {
      const processor = new ToolSearchProcessor({
        tools: definitions,
        search: { autoLoad: true },
        injectCatalog: true,
      });
      const { text, result } = await collectStep(processor, createMockArgs('thread-auto', undefined, activeTools));

      expect(result.tools?.search_tools != null).toBe(expectSearch);
      expect(result.tools?.load_tool).toBeUndefined();
      expect(text.includes('search_tools')).toBe(expectSearch);
      expect(text.includes('Available tools:')).toBe(expectSearch);
      // Auto-load must never advertise a load step, even when search is excluded.
      expect(text.includes('load_tool')).toBe(false);
    });

    it('auto-load still activates matches when search is allowed', async () => {
      const processor = new ToolSearchProcessor({ tools: definitions, search: { autoLoad: true } });

      const first = await processor.processInputStep(createMockArgs('thread-auto-act', undefined, ['search_tools']));
      const searchResult = await first.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      expect(searchResult.results.length).toBeGreaterThan(0);

      const next = await processor.processInputStep(createMockArgs('thread-auto-act', undefined, ['search_tools']));
      expect(next.tools?.weather).toBeDefined();
    });

    it('search-only mode keeps load_tool out of the search description and result', async () => {
      const processor = new ToolSearchProcessor({ tools: definitions });
      const { result } = await collectStep(
        processor,
        createMockArgs('thread-search-only', undefined, ['search_tools']),
      );

      const searchTool = result.tools!.search_tools!;
      expect(String(searchTool.description)).not.toContain('load_tool');

      const searchResult = await searchTool.execute?.({ query: 'weather' }, undefined);
      expect(searchResult.results.length).toBeGreaterThan(0);
      expect(String(searchResult.message)).not.toContain('load_tool');
    });

    it('load-only mode keeps search_tools out of the load description and not-found fallback', async () => {
      const processor = new ToolSearchProcessor({ tools: definitions });
      const { result } = await collectStep(processor, createMockArgs('thread-load-only', undefined, ['load_tool']));

      const loadTool = result.tools!.load_tool!;
      expect(String(loadTool.description)).not.toContain('search_tools');

      // An empty catalog forces the "no suggestions" fallback branch.
      const emptyProcessor = new ToolSearchProcessor({ tools: {} });
      const empty = await collectStep(
        emptyProcessor,
        createMockArgs('thread-load-only-empty', undefined, ['load_tool']),
      );
      const notFound = await empty.result.tools!.load_tool!.execute?.({ toolName: 'does_not_exist' }, undefined);
      expect(notFound.success).toBe(false);
      expect(String(notFound.message)).not.toContain('search_tools');
    });

    it('keeps loaded tools when a later step excludes both meta-tools', async () => {
      const processor = new ToolSearchProcessor({ tools: definitions });

      // Step 1: unrestricted, load a tool into the thread's state.
      const first = await processor.processInputStep(createMockArgs('thread-preserve'));
      await first.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);

      // Step 2: caller allows only the loaded tool; both meta-tools are excluded.
      const { text, result } = await collectStep(processor, createMockArgs('thread-preserve', undefined, ['weather']));

      expect(result.tools?.search_tools).toBeUndefined();
      expect(result.tools?.load_tool).toBeUndefined();
      expect(result.tools?.weather).toBeDefined();
      expect(text).not.toContain('search_tools');
      expect(text).not.toContain('load_tool');
    });
  });

  // Loaded tools are offered at the next step of the same run, so no model-facing
  // text may tell the model to wait for its "next turn" (issue #30217).
  describe('system instruction wording', () => {
    const tools = () => ({
      weather: createMockTool('weather', 'Get weather'),
      calendar: createMockTool('calendar', 'Manage calendar'),
    });

    it('tells the model in autoLoad mode to call the matched tools directly, with no "next turn" delay', async () => {
      const processor = new ToolSearchProcessor({ tools: tools(), search: { autoLoad: true }, injectCatalog: true });

      const text = await collectSystemText(processor, createMockArgs('thread-1'));

      expect(text).toContain('call the tool directly');
      expect(text).not.toContain('next turn');
    });

    // The catalog lists tools that are not offered yet, so it must not tell the
    // model they can be called now (issue #32956).
    it('says the autoLoad catalog tools need a search first and are not callable yet', async () => {
      const processor = new ToolSearchProcessor({ tools: tools(), search: { autoLoad: true }, injectCatalog: true });

      const { text, result } = await collectStep(processor, createMockArgs('thread-1'));

      expect(Object.keys(result.tools ?? {})).toEqual(['search_tools']);
      expect(text).toContain('Available tools:');
      expect(text).toContain('not in your tool list');
      expect(text).toContain('cannot be called yet');
      expect(text).toContain('Call search_tools with a keyword first');
      expect(text).toContain('can be called in the next step');
      expect(text).not.toContain('can be called now');
    });

    it('tells the model in autoLoad mode that searched tools can be called now', async () => {
      const processor = new ToolSearchProcessor({ tools: tools(), search: { autoLoad: true }, injectCatalog: true });

      const result = await processor.processInputStep(createMockArgs('thread-1'));
      const searchResult = await result.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);

      expect(searchResult.message).toContain('Call them now.');
      const next = await processor.processInputStep(createMockArgs('thread-1'));
      expect(next.tools?.weather).toBeDefined();
    });

    // Loads are append-only so the cached prompt prefix stays stable: loading a
    // tool must not rewrite the catalog system message.
    it('keeps the autoLoad catalog text identical after a tool loads', async () => {
      const processor = new ToolSearchProcessor({ tools: tools(), search: { autoLoad: true }, injectCatalog: true });

      const { text: before, result: first } = await collectStep(processor, createMockArgs('thread-1'));
      await first.tools?.search_tools!.execute?.({ query: 'weather' }, undefined);
      const { text: after, result: next } = await collectStep(processor, createMockArgs('thread-1'));

      expect(next.tools?.weather).toBeDefined();
      expect(after).toBe(before);
      expect(after).toContain('`weather`');
      expect(after).toContain('`calendar`');
    });

    it('describes search_tools in autoLoad mode as making tools callable now', async () => {
      const processor = new ToolSearchProcessor({ tools: tools(), search: { autoLoad: true } });

      const result = await processor.processInputStep(createMockArgs('thread-1'));
      const description = result.tools?.search_tools?.description;

      expect(description).toContain('can be called now');
      expect(description).not.toContain('next turn');
    });

    it('never promises a "next turn" in default mode', async () => {
      const processor = new ToolSearchProcessor({ tools: tools(), injectCatalog: true });

      const text = await collectSystemText(processor, createMockArgs('thread-1'));

      expect(text).toContain('search_tools');
      expect(text).not.toContain('next turn');
    });
  });

  describe('injectCatalog', () => {
    it('does not inject the catalog by default', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
      });

      const text = await collectSystemText(processor, createMockArgs('thread-1'));
      expect(text).not.toContain('Available tools:');
    });

    it('injects tool names and descriptions when enabled', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          calendar: createMockTool('calendar', 'Manage calendar'),
        },
        injectCatalog: true,
      });

      const text = await collectSystemText(processor, createMockArgs('thread-1'));
      expect(text).toContain('Available tools:');
      expect(text).toContain('weather');
      expect(text).toContain('Get weather');
      expect(text).toContain('calendar');
      expect(text).toContain('Manage calendar');
    });

    it('allows loading a tool without a prior search (load -> use)', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
        injectCatalog: true,
      });

      const result = await processor.processInputStep(createMockArgs('thread-load'));
      const loadResult = await result.tools?.load_tool!.execute?.({ toolName: 'weather' }, undefined);
      expect(loadResult.success).toBe(true);

      const next = await processor.processInputStep(createMockArgs('thread-load'));
      expect(next.tools?.weather).toBeDefined();
    });

    it('omits filtered-out tools from the injected catalog', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
          secret: createMockTool('secret', 'Secret admin tool'),
        },
        injectCatalog: true,
        filter: ({ toolName }) => toolName !== 'secret',
      });

      const text = await collectSystemText(processor, createMockArgs('thread-1'));
      expect(text).toContain('weather');
      expect(text).not.toContain('Secret admin tool');
    });

    it('includes request-resolved tools when includeResolvedTools is enabled', async () => {
      const processor = new ToolSearchProcessor({
        tools: {
          weather: createMockTool('weather', 'Get weather'),
        },
        injectCatalog: true,
        includeResolvedTools: true,
      });

      const args = createMockArgs('thread-1', {
        dynamic_tool: createMockTool('dynamic_tool', 'A per-request resolved tool'),
      });
      const text = await collectSystemText(processor, args);
      expect(text).toContain('dynamic_tool');
      expect(text).toContain('A per-request resolved tool');
    });
  });
});
