export const SETTLE_MAX_TIMEOUTS = 3;
export const SETTLE_TIMEOUTS_KEY = 'mastra:settle:timeouts';

export const settleTimeouts = (state: Record<string, string>, runId: string): number => {
  const value = state[SETTLE_TIMEOUTS_KEY] ?? '';
  const at = value.lastIndexOf(':');
  return at > 0 && value.slice(0, at) === runId ? Number(value.slice(at + 1)) || 0 : 0;
};
