import { recordFactoryPullRequestProvenance } from '../integrations/github/provenance.js';
import type { FactoryPullRequestProvenanceGithub } from '../integrations/github/provenance.js';
import type { IntegrationStorage } from '../storage/domains/integrations/base.js';
import type { SourceControlStorage } from '../storage/domains/source-control/base.js';
import { FactoryPhaseStateProcessor } from './processor.js';
import type { FactoryPhaseStateProcessorOptions } from './processor.js';

export interface FactoryPhaseGithub {
  integration: FactoryPullRequestProvenanceGithub;
  sourceControl: SourceControlStorage;
  integrations: IntegrationStorage;
}

/**
 * Builds the phase processor the way every Factory host must: OSS and Platform both call this,
 * so a behaviour added here reaches both. `github` is required (pass `undefined` without one)
 * so a host can't drop pull request provenance by leaving it out.
 */
export function createFactoryPhaseStateProcessor({
  github,
  ...options
}: Omit<FactoryPhaseStateProcessorOptions, 'recordPullRequestProvenance'> & {
  github: FactoryPhaseGithub | undefined;
}) {
  return new FactoryPhaseStateProcessor({
    ...options,
    ...(github
      ? {
          recordPullRequestProvenance: input =>
            recordFactoryPullRequestProvenance(
              github.integration,
              github.sourceControl.forIntegration('github'),
              github.integrations.forIntegration('github'),
              options.storage,
              input,
            ),
        }
      : {}),
  });
}
