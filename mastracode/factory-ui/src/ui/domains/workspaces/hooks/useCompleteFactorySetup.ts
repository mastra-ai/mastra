import { toast } from '@mastra/playground-ui/components/Toaster';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { useApiConfig } from '../../../../api/config';
import { isProviderConnected } from './useProviderConnection';
import { queryKeys } from '../../../../api/keys';
import { availableModelsQueryOptions } from '../../../../hooks/useAvailableModels';
import { providersQueryOptions } from '../../../../hooks/use-providers';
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
  defaultFactoryName,
  onboardingModelPlan,
  persistOnboardingFactory,
  persistOnboardingLinkedRepositories,
  readOnboardingFactory,
  readOnboardingLinkedRepositories,
} from '../services/onboardingFlow';
import type { OnboardingDraft } from '../services/onboardingFlow';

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
  return useMutation({
    mutationFn: async (draft: OnboardingDraft) => {
      const parsed = completeOnboardingSchema.safeParse(draft);
      if (!parsed.success) throw new Error('Choose your setup and its required models before creating your factory.');
      const setup = parsed.data;
      const repos = setup.repositories;
      const factoryName = draft.name?.trim() || defaultFactoryName(repos) || repos[0].name;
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
      const linkedIds: string[] = [];
      // One at a time, in pick order: linking reuses the project's source-control connection, which
      // concurrent links could each create. Re-linking a repository a retry already linked returns it.
      for (const repo of repos) {
        await link.mutateAsync({
          factoryProjectId: factory.id,
          repo,
          // Setup selects the repositories itself after the links, so GitHub and GitLab fail the same way.
          selectIntake: false,
          onLinked: async linked => {
            linkedIds.push(linked.projectRepositoryId);
            // Record each link before anything can fail, so a retry after a reload can clean up after it.
            persistOnboardingLinkedRepositories([...new Set([...previouslyLinked, ...linkedIds])]);
          },
        });
      }
      // Only links an earlier attempt made and this selection dropped; a teammate's links are untouched.
      for (const id of previouslyLinked) {
        if (!linkedIds.includes(id)) await unlinkRepository(baseUrl, factory.id, id);
      }
      persistOnboardingLinkedRepositories(linkedIds);
      await Promise.all([
        plan.personalModelId ? setPersonalDefault.mutateAsync(plan.personalModelId) : undefined,
        codeHostSync
          ? applyCodeHostIntake(baseUrl, { factoryProjectId: factory.id, repositories: repos }).catch(
              warnIntakeNotApplied,
            )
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
