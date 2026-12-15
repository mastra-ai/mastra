import type { SpendDimension, TokenSpendData, TokenUsageByAgentRow } from '@mastra/react/hooks/metrics';

export type SpendRow = { key: string; tokens: number; cost: number };

/** Tokens and estimated cost per model or per thread, in the API's ranking. */
export function spendRows({ groups }: TokenSpendData, dimension: SpendDimension): SpendRow[] {
  return groups.map(group => ({
    key: String(group.dimensions[dimension] ?? 'unknown'),
    tokens: group.value,
    cost: group.estimatedCost ?? 0,
  }));
}

/** Agents' token usage (`useTokenUsageByAgentMetrics`) as spend rows, ranked like models and threads. */
export const agentSpendRows = (agents: TokenUsageByAgentRow[]): SpendRow[] =>
  agents.map(a => ({ key: a.name, cost: a.cost ?? 0, tokens: a.total }));
