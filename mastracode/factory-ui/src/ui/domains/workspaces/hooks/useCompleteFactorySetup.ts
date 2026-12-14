import { toast } from '@mastra/playground-ui/components/Toaster';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { useApiConfig } from '../../../../api/config';
import { isProviderConnected } from './useProviderConnection';
import { queryKeys } from '../../../../api/keys';
import { availableModelsQueryOptions } from '../../../../hooks/useAvailableModels';
import { providersQueryOptions, useConnectMastraGateway } from '../../../../hooks/use-providers';
import { useLinkRepositoryMutation } from '../../../../hooks/useFactories';
import { useSetDefaultModel } from '../../../../hooks/use-default-model';
import {
  createFactoryProject,
  deleteFactoryProject,
  fetchFactoryProject,
  unlinkRepository,
  updateFactoryProject,
} from '../services/github';
import { applyCodeHostIntake } from '../services/onboardingIntake';
import {
  clearOnboardingFlow,
  completeOnboardingSchema,
  onboardingModelPlan,
  persistOnboardingFactory,
  persistOnboardingLinkedRepositories,
  readOnboardingFactory,
  readOnboardingLinkedRepositories,
  resolveGatewayModelId,
} from '../services/onboardingFlow';
import type { OnboardingDraft, OnboardingGatewayConnect } from '../services/onboardingFlow';

export interface CompleteFactorySetupInput {
  draft: OnboardingDraft;
  /** Mastra Gateway connections to make before the factory is created; the draft already holds their models. */
  gatewayConnects?: OnboardingGatewayConnect[];
}

async function findPendingFactory(baseUrl: string, pendingId: string) {
  try {
    return await fetchFactoryProject(baseUrl, pendingId);
  } catch (error) {
    if (error instanceof Error && 'status' in error && (error.status === 404 || error.status === 403)) return undefined;
    throw error;
  }
}

/**
 * The Factory exists and its repository is linked by now, so an intake failure must not strand the
 * user in onboarding: warn, and leave them to pick sources in Settings › Work Intake. GitHub and
 * GitLab both land here. Only a switch that is on reaches here; with it off, setup writes no intake.
 */
function warnIntakeNotApplied() {
  toast.warning("Issues won't sync yet", { description: 'Choose sources in Settings › Work Intake.' });
}

export function useCompleteFactorySetup({ local }: { local: boolean }) {
  const { baseUrl, mastra } = useApiConfig();
  const web = mastra.getFactoryWeb();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const link = useLinkRepositoryMutation();
  const setPersonalDefault = useSetDefaultModel();
  const connectGateway = useConnectMastraGateway();

  /**
   * Connects each account's gateway that is not connected yet, then moves the account onto a model the
   * connected gateway offers. Already-connected gateways are left alone, so retrying Create never reconnects.
   */
  const connectGateways = async (draft: OnboardingDraft, connects: OnboardingGatewayConnect[]) => {
    const { providers } = await queryClient.query({ ...providersQueryOptions(web), staleTime: 0 });
    const gateway = providers.find(provider => provider.connectWithMastraAccount);
    if (!gateway) throw new Error('Mastra Gateway is no longer available. Choose another provider.');
    const next = { ...draft };
    for (const { account, credentialScope } of connects) {
      if (!isProviderConnected(gateway, local ? undefined : account, 'api_key')) {
        await connectGateway.mutateAsync({ scope: credentialScope });
      }
      const field = account === 'org' ? 'model' : 'personal';
      const shown = next[field];
      if (!shown) continue;
      const catalog = await queryClient.query({
        ...availableModelsQueryOptions(web, { scope: account }),
        staleTime: 0,
      });
      const modelId = resolveGatewayModelId(catalog.models, gateway.provider, shown.modelId);
      if (!modelId) {
        const name = account === 'org' ? 'the company account' : 'your account';
        throw new Error(`Mastra Gateway has no models available for ${name}. Choose another provider.`);
      }
      next[field] = { providerId: gateway.provider, method: 'api_key', modelId };
    }
    return next;
  };

  return useMutation({
    mutationFn: async ({ draft: submitted, gatewayConnects = [] }: CompleteFactorySetupInput) => {
      const draft = gatewayConnects.length ? await connectGateways(submitted, gatewayConnects) : submitted;
      const parsed = completeOnboardingSchema.safeParse(draft);
      if (!parsed.success) throw new Error('Choose your setup and its required models before creating your factory.');
      const setup = parsed.data;
      const repo = setup.repository;
      const factoryName = draft.name?.trim() || repo.name;
      const modelScope = setup.modelScope;
      // Read from the raw draft: the completion schema strips fields it doesn't know. Only an
      // explicit `false` turns the switch off, so the repository is selected by default.
      const codeHostSync = draft.codeHostSync !== false;
      const plan = onboardingModelPlan(setup);
      const [providers, catalogs] = await Promise.all([
        queryClient.query({ ...providersQueryOptions(web), staleTime: 0 }),
        Promise.all(
          plan.checks.map(({ scope }) =>
            queryClient.query({
              ...availableModelsQueryOptions(web, { scope }),
              staleTime: 0,
            }),
          ),
        ),
      ]);
      for (const [index, { scope, choice }] of plan.checks.entries()) {
        const account = scope === 'org' ? 'the company account' : 'your account';
        if (
          !catalogs[index].models.some(model => model.id === choice.modelId && model.provider === choice.providerId)
        ) {
          throw new Error(`${choice.modelId} is no longer available for ${account}. Choose another model.`);
        }
        const provider = providers.providers.find(item => item.provider === choice.providerId);
        if (!provider || !isProviderConnected(provider, local ? undefined : scope, choice.method)) {
          throw new Error(`The connection for ${account} has changed. Review your provider connection.`);
        }
      }

      const pendingId = readOnboardingFactory();
      let existing = pendingId ? await findPendingFactory(baseUrl, pendingId) : undefined;
      if (existing && existing.modelScope !== modelScope) {
        // Recreate the unfinished project rather than bypassing the admin gate on scope changes.
        await deleteFactoryProject(baseUrl, existing.id);
        existing = undefined;
      }
      const factory =
        existing ??
        (await createFactoryProject(baseUrl, { name: factoryName, modelScope, defaultModelId: plan.factoryModelId }));
      // Linking refetches the Factory list; the marker keeps the root guard from leaving onboarding.
      persistOnboardingFactory(factory.id);
      if (existing) {
        await updateFactoryProject(baseUrl, factory.id, { name: factoryName, defaultModelId: plan.factoryModelId });
      }
      const previouslyLinked = existing ? readOnboardingLinkedRepositories() : [];
      await link.mutateAsync({
        factoryProjectId: factory.id,
        repo,
        // Setup selects the repository itself after the link, so GitHub and GitLab fail the same way.
        selectIntake: false,
        onLinked: async linked => {
          const onboardingLinks = [...new Set([...previouslyLinked, linked.projectRepositoryId])];
          // Record the new link before cleanup can fail, including across a reload and another repo choice.
          persistOnboardingLinkedRepositories(onboardingLinks);
          for (const id of onboardingLinks) {
            if (id !== linked.projectRepositoryId) await unlinkRepository(baseUrl, factory.id, id);
          }
          persistOnboardingLinkedRepositories([linked.projectRepositoryId]);
        },
      });
      await Promise.all([
        plan.personalModelId ? setPersonalDefault.mutateAsync(plan.personalModelId) : undefined,
        codeHostSync
          ? applyCodeHostIntake(baseUrl, { factoryProjectId: factory.id, repository: repo }).catch(warnIntakeNotApplied)
          : undefined,
      ]);
      return factory.id;
    },
    onSuccess: async factoryId => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.factories() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.intakeConfig() }),
      ]);
      clearOnboardingFlow();
      void navigate(`/factories/${factoryId}`);
    },
  });
}
