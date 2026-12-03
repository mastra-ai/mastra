import type { AgentChatModel } from '@mastra/playground-ui/domains/agents/chat';
import { cleanProviderId } from '@mastra/playground-ui/domains/llm';
import { StaleModelWarning } from '../components/stale-model-warning';
import { usePlaygroundModelOptional } from '../context/playground-model-context';
import { useBuilderModelPolicy } from '@/domains/agent-builder';
import { useAgentBuilderAllowedModels } from '@/domains/agent-builder/hooks/use-agent-builder-allowed-models';
import { useModelPickerProviders } from '@/domains/llm/hooks/use-model-picker-providers';

/**
 * The model Studio's chat runs on, for the composer's picker: this Studio's providers (admin policy applied, the
 * Mastra Gateway first), the agent's pick, and a warning when an admin no longer allows it. `undefined` outside an
 * agent's chat, so the composer shows no picker there.
 */
export function useComposerModel(): AgentChatModel | undefined {
  const selection = usePlaygroundModelOptional();
  const policy = useBuilderModelPolicy();
  const { providers, isLoading, resolveProviderId } = useModelPickerProviders();
  const allowed = useAgentBuilderAllowedModels();

  if (!selection) return undefined;
  const { provider, model, agentModel, resetModel, setModel, modelWarning } = selection;
  const fullProviderId = resolveProviderId(provider);
  const picked = cleanProviderId(provider);

  const stale = isDisallowedModel({ provider: picked, model, policy, allowed });
  const warning = modelWarning || (stale ? <StaleModelWarning provider={provider} model={model} /> : undefined);

  return {
    providers,
    value: fullProviderId ? { provider: fullProviderId, model } : undefined,
    onValueChange: next => setModel(next.provider, next.model),
    defaultModel: agentModel && { provider: resolveProviderId(agentModel.provider), model: agentModel.model },
    reset: resetModel && { label: "Reset to the agent's model", onClick: resetModel },
    loading: isLoading,
    lockedLabel: policy.active && policy.pickerVisible === false ? lockedLabel(provider, model) : undefined,
    warning,
  };
}

const lockedLabel = (provider: string, model: string) =>
  provider && model ? `${provider}/${model}` : 'Locked by admin';

/** An admin's model policy no longer allows the picked model. Unknown until the allowed models load. */
function isDisallowedModel({
  provider,
  model,
  policy,
  allowed,
}: {
  provider: string;
  model: string;
  policy: ReturnType<typeof useBuilderModelPolicy>;
  allowed: ReturnType<typeof useAgentBuilderAllowedModels>;
}) {
  if (!provider || !model) return false;
  if (!policy.active || policy.allowed === undefined) return false;
  if (allowed.isLoading || allowed.isError) return false;
  return !allowed.models.some(entry => cleanProviderId(entry.provider) === provider && entry.model === model);
}
