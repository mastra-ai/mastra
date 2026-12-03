import { it, expect } from 'vitest';
import { z } from 'zod/v4';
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
});
