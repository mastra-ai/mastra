interface ModelAgent {
  getModel?: () => Promise<{ provider: string; modelId: string }> | { provider: string; modelId: string };
}

/** `provider/modelId` for an agent's model, or `undefined` if it can't be resolved. */
export async function agentModelLabel(agent: object): Promise<string | undefined> {
  const { getModel } = agent as ModelAgent;
  if (typeof getModel !== 'function') return undefined;
  try {
    const { provider, modelId } = await getModel.call(agent);
    return provider ? `${provider}/${modelId}` : modelId;
  } catch {
    return undefined;
  }
}
