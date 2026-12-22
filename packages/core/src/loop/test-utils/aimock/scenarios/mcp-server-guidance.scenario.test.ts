import { it, expect } from 'vitest';
import { z } from 'zod/v4';
import type { ToolsInput } from '../../../../agent';
import type { Processor } from '../../../../processors';
import { createTool } from '../../../../tools';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * Regression class: MCP server guidance.
 *
 * A tool from an MCP server that opted in with `forwardInstructions` carries the
 * server's instructions. They must reach the model as their own system message
 * after the agent's instructions, on every engine.
 */
const INSTR = 'BASE_INSTRUCTIONS';
const GUIDANCE = 'Always pass the ticket id in uppercase.';

const ticketTool = createTool({
  id: 'lookupTicket',
  description: 'Look up a ticket',
  inputSchema: z.object({}),
  mcpMetadata: { serverName: 'tickets', serverInstructions: GUIDANCE, forwardInstructions: true },
  execute: async () => ({ ok: true }),
});

/** Selects the ticket tool through the request context and adds a system message of its own. */
const selectTickets: Processor = {
  id: 'select-tickets',
  processInput: ({ messageList, requestContext }) => {
    requestContext?.set('tickets', true);
    messageList.addSystem('PROCESSOR_NOTE', 'processor-note');
    return messageList;
  },
};

describeForAllEngines('AIMock loop scenario: MCP server guidance', engine => {
  const getMock = useLoopScenarioAimock();

  it('sends forwarded MCP server instructions as a separate system message', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'ok' });
    const { agent } = await createSharedAgent(llm, {
      engine,
      instructions: INSTR,
      tools: { lookupTicket: ticketTool },
    });

    const result: any = await agent.stream('hi');
    const output = result.output ?? result;
    for await (const _ of result.fullStream) {
      // drain
    }
    expect(await output.text).toBe('ok');

    const requests = llm.getRequests();
    expect(requests).toHaveLength(1);
    const messages = (requests[0]!.body as any).messages as Array<{ role: string; content: unknown }>;
    const system = messages
      .filter(m => m.role === 'system' || m.role === 'developer')
      .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));

    expect(system).toEqual([INSTR, `## Guidance from MCP server "tickets"\n\n${GUIDANCE}`]);
  });

  it('sends a per-call system message after the MCP guidance', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'ok' });
    const { agent } = await createSharedAgent(llm, {
      engine,
      instructions: INSTR,
      tools: { lookupTicket: ticketTool },
    });

    const result: any = await agent.stream('hi', { system: 'CALL_SYSTEM' });
    const output = result.output ?? result;
    for await (const _ of result.fullStream) {
      // drain
    }
    expect(await output.text).toBe('ok');

    const body = llm.getRequests()[0]!.body as any;
    const system = (body.messages as Array<{ role: string; content: unknown }>)
      .filter(m => m.role === 'system' || m.role === 'developer')
      .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    expect(system).toEqual([INSTR, `## Guidance from MCP server "tickets"\n\n${GUIDANCE}`, 'CALL_SYSTEM']);
  });

  // A file-routed agent's tools are static, so there is no `tools` resolver for a processor to steer.
  // Non-durable agents resolve tools alongside input processors, so they never see the selection yet.
  const itSelectsTools = engine === 'fs' ? it.skip : engine === 'normal' ? it.fails : it;
  itSelectsTools('sends the tool an input processor selects with its guidance, in the guidance slot', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'ok' });
    const { agent } = await createSharedAgent(llm, {
      engine,
      instructions: INSTR,
      tools: ({ requestContext }): ToolsInput => (requestContext.get('tickets') ? { lookupTicket: ticketTool } : {}),
      inputProcessors: [selectTickets],
    });

    const result: any = await agent.stream('hi');
    const output = result.output ?? result;
    for await (const _ of result.fullStream) {
      // drain
    }
    expect(await output.text).toBe('ok');

    const requests = llm.getRequests();
    expect(requests).toHaveLength(1);
    const body = requests[0]!.body as any;
    expect((body.tools ?? []).map((tool: any) => tool.function.name)).toEqual(['lookupTicket']);
    const system = (body.messages as Array<{ role: string; content: unknown }>)
      .filter(m => m.role === 'system' || m.role === 'developer')
      .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    expect(system).toEqual([INSTR, `## Guidance from MCP server "tickets"\n\n${GUIDANCE}`, 'PROCESSOR_NOTE']);
  });

  // A file-routed agent's tools are static, so there is no `tools` resolver to fail.
  // A failing resolver fails a non-durable agent's stream instead.
  const itResolves = engine === 'fs' || engine === 'normal' ? it.skip : it;
  itResolves('never sends the tool without its guidance when the tools resolver fails once', async () => {
    const llm = getMock();
    llm.on({ endpoint: 'chat' }, { content: 'ok' });
    let resolverCalls = 0;
    const { agent } = await createSharedAgent(llm, {
      engine,
      instructions: INSTR,
      tools: (): ToolsInput => {
        if (resolverCalls++ === 0) throw new Error('tools backend unavailable');
        return { lookupTicket: ticketTool };
      },
    });

    const result: any = await agent.stream('hi');
    const output = result.output ?? result;
    for await (const _ of result.fullStream) {
      // drain
    }
    expect(await output.text).toBe('ok');

    const body = llm.getRequests()[0]!.body as any;
    const sendsTool = (body.tools ?? []).some((tool: any) => tool.function.name === 'lookupTicket');
    const system = (body.messages as Array<{ role: string; content: unknown }>)
      .filter(m => m.role === 'system' || m.role === 'developer')
      .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    expect(system.includes(`## Guidance from MCP server "tickets"\n\n${GUIDANCE}`)).toBe(sendsTool);
  });
});
