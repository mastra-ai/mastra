import { onboardingCreateReadiness } from '../services/onboardingFlow';
import type {
  OnboardingDraft,
  OnboardingGatewayConnect,
  OnboardingMissingField,
  OnboardingModelScope,
} from '../services/onboardingFlow';
import { useOnboardingModelLane } from './useOnboardingModelLane';
import type { OnboardingModelLane } from './useOnboardingModelLane';
import { companyAccountNeedsAdmin } from './useProviderConnection';

export interface OnboardingModelSetup {
  scope: OnboardingModelScope;
  /** A member cannot use the company account until an admin connects one. */
  companyLocked: boolean;
  company: OnboardingModelLane;
  personal: OnboardingModelLane;
  /** The draft Create submits: the active scope with each lane's resolved choice. */
  draft: OnboardingDraft;
  /** The Mastra Gateway connections Create makes before it creates the factory, one per account that needs one. */
  gatewayConnects: OnboardingGatewayConnect[];
  canCreate: boolean;
  /** The fields that keep Create disabled; empty once it can run. */
  missing: OnboardingMissingField[];
}

/** Local mode has one connection; a locked company account leaves personal accounts; otherwise the stored choice. */
function resolveScope({
  local,
  companyLocked,
  stored,
}: {
  local: boolean;
  companyLocked: boolean;
  stored?: OnboardingModelScope;
}): OnboardingModelScope {
  if (local) return 'factory';
  if (companyLocked) return 'user';
  return stored ?? 'factory';
}

export function useOnboardingModelSetup({
  draft,
  local,
  onDraftChange,
}: {
  draft: OnboardingDraft;
  local: boolean;
  onDraftChange: (patch: Partial<OnboardingDraft>) => void;
}): OnboardingModelSetup {
  const company = useOnboardingModelLane({
    scope: 'org',
    saved: draft.model,
    onSave: model => onDraftChange({ model }),
  });
  const companyLocked = !local && companyAccountNeedsAdmin(company.connection);
  const scope = resolveScope({ local, companyLocked, stored: draft.modelScope });
  const personal = useOnboardingModelLane({
    scope: 'user',
    saved: draft.personal,
    // Hybrid sessions run on the user's own account, which the organization-billed gateway doesn't fit.
    offersGateway: scope !== 'hybrid',
    // Personal accounts are a locked member's only way forward, so it is stored with their choice: a
    // provider they add (a custom one counts for every scope) can unlock the company account, and the
    // scope must not then fall back to it.
    onSave: next => onDraftChange(companyLocked ? { personal: next, modelScope: 'user' } : { personal: next }),
  });
  // A gateway Create would connect only counts for an account the answer uses: Create connects nothing else.
  const usesCompany = local || scope !== 'user';
  const usesPersonal = !local && scope !== 'factory';
  const gatewayConnects: OnboardingGatewayConnect[] = [
    ...(usesCompany && company.connectsOnCreate
      ? [{ account: 'org' as const, credentialScope: company.connection.credentialScope }]
      : []),
    ...(usesPersonal && personal.connectsOnCreate
      ? [{ account: 'user' as const, credentialScope: personal.connection.credentialScope }]
      : []),
  ];
  const effective: OnboardingDraft = {
    repository: draft.repository,
    name: draft.name,
    modelScope: scope,
    model: company.connectsOnCreate && !usesCompany ? undefined : company.choice,
    personal: personal.connectsOnCreate && !usesPersonal ? undefined : personal.choice,
    // The Work step's switch decides the intake write Create makes, so it rides with the draft.
    codeHostSync: draft.codeHostSync,
  };
  const readiness = onboardingCreateReadiness(effective);
  return {
    scope,
    companyLocked,
    company,
    personal,
    draft: effective,
    gatewayConnects,
    canCreate: readiness.ready,
    missing: readiness.missing,
  };
}
