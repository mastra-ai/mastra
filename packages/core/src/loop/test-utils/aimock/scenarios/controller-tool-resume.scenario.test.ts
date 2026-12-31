import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import type { AgentController } from '../../../../agent-controller';
import { createTestController } from '../../../../agent-controller/test-utils';
import type { AgentControllerEvent } from '../../../../agent-controller/types';
import { createTool } from '../../../../tools';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

describeForAllEngines('Controller tool resume', engine => {
  const getMock = useLoopScenarioAimock();
  const inngestOnly = engine === 'inngest' ? it : it.skip;

  async function setup() {
    const llm = getMock();
    const answers: string[] = [];
    const ask = createTool({
      id: 'ask',
      description: 'Ask the user for a destination',
      inputSchema: z.object({}),
      suspendSchema: z.object({}),
      resumeSchema: z.object({ destination: z.string() }),
      execute: async (_input, context) => {
        const resumed = context?.agent?.resumeData;
        if (!resumed) return context?.agent?.suspend({});
        answers.push(resumed.destination);
        return { itinerary: `Trip to ${resumed.destination}` };
      },
    });
    llm.on(
      { endpoint: 'chat', sequenceIndex: 0 },
      { toolCalls: [{ id: 'destination-call', name: 'ask', arguments: {} }] },
    );
    llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: 'Your itinerary is ready.' });
    const { agent, mastra } = await createSharedAgent(llm, { engine, tools: { ask } });
    const controller: AgentController = createTestController({
      agent,
      // Inngest scenarios share one Mastra and its storage; keep each test on its own thread.
      id: `controller-tool-resume-${randomUUID()}`,
    });
    controller.__registerMastra(mastra);
    await controller.init();
    const session = await controller.createSession({ id: 'test-session', ownerId: 'test-owner' });
    const events: AgentControllerEvent[] = [];
    session.subscribe(event => events.push(event));
    await session.permissions.setForTool({ toolName: 'ask', policy: 'allow' });
    const suspended = () => {
      const address = events.find(event => event.type === 'tool_suspended');
      return address?.type === 'tool_suspended' && address.runId && address.threadId && address.resourceId
        ? {
            toolCallId: address.toolCallId,
            runId: address.runId,
            threadId: address.threadId,
            resourceId: address.resourceId,
          }
        : undefined;
    };
    return { llm, answers, agent, mastra, controller, session, events, suspended };
  }

  async function expectResumedOriginalCall({ llm, answers, events }: Awaited<ReturnType<typeof setup>>) {
    await expect
      .poll(
        () => {
          expect(events.filter(event => event.type === 'error')).toEqual([]);
          return events.some(event => event.type === 'agent_end' && event.reason === 'complete');
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    expect(answers).toEqual(['Kyoto']);
    expect(events.filter(event => event.type === 'tool_end' && event.toolCallId === 'destination-call')).toEqual([
      expect.objectContaining({ result: { itinerary: 'Trip to Kyoto' } }),
    ]);
    const requests = llm.getRequests();
    expect(requests).toHaveLength(2);
    const followUp = JSON.stringify(requests[1]?.body.messages);
    expect(followUp).toContain('destination-call');
    expect(followUp).toContain('Trip to Kyoto');
    expect(JSON.stringify(events)).toContain('Your itinerary is ready.');
  }

  it('continues the original run when the user answers a suspended tool (#29038)', async () => {
    const ctx = await setup();
    try {
      await ctx.session.sendMessage({ content: 'Plan a trip.' });
      expect(ctx.events).toContainEqual(expect.objectContaining({ type: 'agent_end', reason: 'suspended' }));
      const address = ctx.suspended();
      expect(address?.toolCallId).toBe('destination-call');
      if (!address) throw new Error('Expected the controller to publish a suspension address');

      await ctx.session.respondToToolSuspension({ address, resumeData: { destination: 'Kyoto' } });
      await expectResumedOriginalCall(ctx);
    } finally {
      await ctx.controller.destroy();
    }
  }, 30_000);

  inngestOnly(
    'sendStreamResume rejects a mismatched tool call without consuming the suspension (#29038)',
    async () => {
      const ctx = await setup();
      try {
        await ctx.session.sendMessage({ content: 'Plan a trip.' });
        const address = ctx.suspended();
        if (!address) throw new Error('Expected the controller to publish a suspension address');
        await expect
          .poll(async () => (await ctx.agent.listSuspendedRuns(address)).runs.map(run => run.runId), {
            timeout: 10_000,
          })
          .toEqual([address.runId]);

        await expect(
          ctx.agent.sendStreamResume({ ...address, toolCallId: 'other-call', resumeData: { destination: 'Oslo' } }),
        ).rejects.toMatchObject({ id: 'AGENT_SEND_STREAM_RESUME_NO_SUSPENDED_THREAD_RUN' });
        expect(ctx.answers).toEqual([]);
        expect(ctx.llm.getRequests()).toHaveLength(1);

        await expect(
          ctx.agent.sendStreamResume({ ...address, resumeData: { destination: 'Kyoto' } }),
        ).resolves.toMatchObject({ accepted: true, runId: address.runId, toolCallId: 'destination-call' });
        await expect.poll(() => ctx.llm.getRequests().length, { timeout: 10_000 }).toBe(2);
        expect(ctx.answers).toEqual(['Kyoto']);
        expect(JSON.stringify(ctx.llm.getRequests()[1]?.body.messages)).toContain('Trip to Kyoto');
      } finally {
        await ctx.controller.destroy();
      }
    },
    45_000,
  );

  inngestOnly(
    'resolves an uncached owner whose suspended snapshot is persisted after the response (#29038)',
    async () => {
      const ctx = await setup();
      const workflowsStore = (await ctx.mastra.getStorage()?.getStore('workflows'))!;
      const loopWorkflowName = (ctx.agent as unknown as { durableLoopWorkflowName: string }).durableLoopWorkflowName;
      const persist = workflowsStore.persistWorkflowSnapshot;
      let release!: () => void;
      const barrier = new Promise<void>(resolve => (release = resolve));
      // The engine rewrites the outer snapshot after reporting the suspension;
      // only that rewrite makes the run listable, so hold it for this run.
      let reportedRunId: string | undefined;
      ctx.session.subscribe(event => {
        if (event.type === 'tool_suspended') reportedRunId ??= event.runId;
      });
      let held = 0;
      workflowsStore.persistWorkflowSnapshot = async function (args) {
        if (
          args.workflowName === loopWorkflowName &&
          args.runId === reportedRunId &&
          args.snapshot?.status === 'suspended'
        ) {
          held++;
          await barrier;
        }
        return persist.call(this, args);
      };
      try {
        await ctx.session.sendMessage({ content: 'Plan a trip.' });
        const address = ctx.suspended()!;
        expect(address?.runId).toBe(reportedRunId);
        await expect.poll(() => held, { timeout: 10_000 }).toBeGreaterThan(0);

        let settled = false;
        const responded = ctx.session
          .respondToToolSuspension({ address, resumeData: { destination: 'Kyoto' } })
          .finally(() => (settled = true));
        expect((await ctx.agent.listSuspendedRuns(address)).runs).toEqual([]);
        expect(settled).toBe(false);

        release();
        await responded;
        await expectResumedOriginalCall(ctx);
      } finally {
        release();
        workflowsStore.persistWorkflowSnapshot = persist;
        await ctx.controller.destroy();
      }
    },
    45_000,
  );
});
