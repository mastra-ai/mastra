import { emptyAnswer, requestKey, toDashboardResult } from '@mastra/react/hooks/dashboards';
import type { DashboardAnswer, DashboardRequest } from '@mastra/react/hooks/dashboards';
import type { App } from '@modelcontextprotocol/ext-apps';
import { useQueries } from '@tanstack/react-query';
import { z } from 'zod';
import { QUERY_OBSERVABILITY_TOOL } from './tool';

const toolOutput = z.object({ data: z.unknown(), refused: z.string().optional() });

/**
 * A read the server refused as asked, shaped like the HTTP client's 422 so `ChartCardError` shows
 * its reason instead of offering a retry that would get the same answer.
 */
const refusal = (message: string) =>
  Object.assign(new Error(message), { status: 422, body: { issues: [{ message }] } });

/**
 * Asks the server's `queryObservability` tool for one request's answer: the action is the request's
 * method, the args are sent as planned, with the widget's `project` when it has one. An
 * unsatisfiable request answers empty without a call. A `refused` answer fails the read with its reason.
 */
async function ask(app: App, request: DashboardRequest, project: string | undefined): Promise<DashboardAnswer> {
  if (request.unsatisfiable) return emptyAnswer(request.method);
  // Tool-call arguments must be JSON: the planned window holds `Date`s, which hosts such as Codex
  // refuse instead of serializing.
  const args = JSON.parse(JSON.stringify(request.args)) as Record<string, unknown>;
  const result = await app.callServerTool({
    name: QUERY_OBSERVABILITY_TOOL,
    arguments: { action: request.method, args, ...(project ? { project } : {}) },
  });
  const text = result.content.find(block => block.type === 'text')?.text;
  if (result.isError) throw new Error(text ?? `${QUERY_OBSERVABILITY_TOOL} failed.`);
  const output = toolOutput.safeParse(result.structuredContent);
  if (!output.success) throw new Error(`${QUERY_OBSERVABILITY_TOOL} returned no data.`);
  if (output.data.refused) throw refusal(output.data.refused);
  // The tool returns the action's answer as the Mastra server sent it.
  return { method: request.method, data: output.data.data } as DashboardAnswer;
}

/**
 * Sends the requests through the tool, as plain results lined up with `requests` (an `undefined`
 * request keeps its slot). The window is frozen when the app opens, so an answer never goes stale.
 */
export function useToolResults(app: App, requests: (DashboardRequest | undefined)[], project: string | undefined) {
  const sent = requests.filter(request => request !== undefined);
  const queries = useQueries({
    queries: sent.map(request => ({
      queryKey: [...requestKey(request), project],
      queryFn: () => ask(app, request, project),
      staleTime: Infinity,
    })),
  });
  let next = 0;
  return {
    results: requests.map(request => (request ? toDashboardResult(queries[next++]!) : undefined)),
    retry: () => queries.forEach(query => query.isError && void query.refetch()),
  };
}
