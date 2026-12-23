import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';
import { Memory } from './index';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function model(respond: (props: any) => { toolName: string } | string) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async props => {
      call++;
      const answer = respond(props);
      const content: any[] =
        typeof answer === 'string'
          ? [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: answer },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ]
          : [
              { type: 'tool-call', toolCallId: `call-${call}`, toolName: answer.toolName, input: '{}' },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ];
      return {
        stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...content]),
      };
    },
  });
}

describe('default goal judge with observational memory retrieval', () => {
  it.each([
    { name: 'retrieval only', options: {} },
    {
      name: 'managed working memory',
      options: { workingMemory: { enabled: true }, observation: { manageWorkingMemory: true } },
    },
    {
      name: 'agent-managed working memory',
      options: { workingMemory: { enabled: true, agentManaged: true } },
      agentTool: 'updateWorkingMemory',
    },
  ])('decides without being offered memory tools: $name (#32833)', async ({ options, agentTool = 'recall' }) => {
    const { observation, ...memoryOptions } = options as Record<string, any>;
    const omModel = model(() => 'unused') as any;
    const judgeRequests: any[] = [];
    const agentTools: string[][] = [];

    const agent = new Agent({
      id: 'goal-agent',
      name: 'goal-agent',
      instructions: 'You work toward goals.',
      model: model(props => {
        agentTools.push((props.tools ?? []).map((tool: any) => tool.name));
        return 'Working on it.';
      }) as any,
      memory: new Memory({
        options: {
          ...memoryOptions,
          observationalMemory: { model: omModel, retrieval: true, ...(observation ? { observation } : {}) },
        } as any,
      }),
      goal: {
        judge: model(props => {
          judgeRequests.push(props);
          const [tool] = props.tools ?? [];
          return tool ? { toolName: tool.name } : JSON.stringify({ decision: 'done', reason: 'goal satisfied' });
        }) as any,
      },
    });
    new Mastra({ agents: { 'goal-agent': agent }, storage: new InMemoryStore(), logger: false });
    await agent.setObjective('Reach the goal', { threadId: 'thread-1', resourceId: 'resource-1' });

    const stream = await agent.stream('go', { memory: { resource: 'resource-1', thread: 'thread-1' }, maxSteps: 3 });
    await stream.consumeStream();

    expect(agentTools[0]).toEqual(expect.arrayContaining(['recall', agentTool]));
    expect(judgeRequests.flatMap(request => (request.tools ?? []).map((tool: any) => tool.name))).toEqual([]);
    expect(JSON.stringify(judgeRequests[0].prompt)).not.toContain('recall');
    expect((await agent.getObjective({ threadId: 'thread-1' }))?.status).toBe('done');
  });
});
