import { expectTypeOf, it } from 'vitest';
import type { PlatformGithubIntegration } from '../integrations/platform/github/integration.js';
import type { FactoryPhaseGithub } from './phase-processor.js';

it('accepts the Platform GitHub adapter as the phase processor GitHub access', () => {
  expectTypeOf<PlatformGithubIntegration>().toExtend<FactoryPhaseGithub['integration']>();
});
