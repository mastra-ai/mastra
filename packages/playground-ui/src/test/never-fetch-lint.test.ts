import { RuleTester } from 'oxlint/plugins-dev';
import { describe, it } from 'vitest';

import mastraPlugin from '../../../_config/src/oxlint-plugin.js';
import config from '../../oxlint.config';

RuleTester.describe = (name, run) => {
  if (name === 'valid') return describe('when a domain file gets its data from the host', run);
  if (name === 'invalid') return describe('when a domain file reaches the server itself', run);
  return describe(name, run);
};
RuleTester.it = it;

const domainRule = config.overrides?.find(override => override.files.includes('src/domains/**/*.{ts,tsx}'))?.rules?.[
  'mastra/restricted-syntax'
];
if (!Array.isArray(domainRule)) throw new Error('src/domains/** has no mastra/restricted-syntax rule');
const [, ...selectors] = domainRule;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'tsx' } } });
const neverFetch = {
  message:
    'Domain components never fetch. The host app calls the data hook from `@mastra/react/hooks/<domain>` ' +
    'and passes the records down as props.',
};
const noLoadingProps = {
  message:
    'Domain components never take loading or error flags. The host renders an exported `XxxSkeleton` ' +
    'while loading and an `XxxError` on failure, and the component only once its data has arrived. ' +
    'For an action, return a promise from the callback and let the component track it.',
};

tester.run('never-fetch', mastraPlugin.rules['restricted-syntax'], {
  valid: [
    {
      name: 'allows a type from a data hook module',
      code: "import type { SSOLoginResponse } from '@mastra/react/hooks/auth';",
      options: selectors,
    },
    {
      name: 'allows a pure helper from a data hook module',
      code: "import { is401UnauthorizedError } from '@mastra/react/hooks/query';",
      options: selectors,
    },
    {
      name: 'allows a UI hook',
      code: "import { useState } from 'react';",
      options: selectors,
    },
    {
      name: 'allows a callback the host passes in',
      code: 'export function LogIn({ onLogIn }: { onLogIn: () => Promise<void> }) { return onLogIn(); }',
      options: selectors,
    },
    {
      name: 'allows an error part to take the error it draws',
      code: 'interface ChartCardErrorProps { error: Error }',
      options: selectors,
    },
  ],
  invalid: [
    {
      name: 'flags a data hook',
      code: "import { useAgents } from '@mastra/react/hooks/agents';",
      options: selectors,
      errors: [neverFetch],
    },
    {
      name: 'flags the client',
      code: "import { useMastraClient } from '@mastra/react';",
      options: selectors,
      errors: [neverFetch],
    },
    {
      name: 'flags a request helper',
      code: "import { makeSSOLoginRequest } from '@mastra/react/hooks/auth';",
      options: selectors,
      errors: [neverFetch],
    },
    {
      name: 'flags a data hook handed on to hosts',
      code: "export { useWorkspaceDirectory } from '@mastra/react/hooks/workspace';",
      options: selectors,
      errors: [neverFetch],
    },
    {
      name: 'flags a request helper handed on to hosts',
      code: "export { makeSSOLoginRequest } from '@mastra/react/hooks/auth';",
      options: selectors,
      errors: [neverFetch],
    },
    {
      name: 'flags fetch',
      code: "export const load = () => fetch('/api/audit');",
      options: selectors,
      errors: [neverFetch],
    },
    {
      name: 'flags fetch through the window',
      code: "export const load = () => window.fetch('/api/audit');",
      options: selectors,
      errors: [neverFetch],
    },
    {
      name: 'flags a loading flag',
      code: 'type AgentListProps = { isLoading: boolean };',
      options: selectors,
      errors: [noLoadingProps],
    },
    {
      name: 'flags an error on a part that does not draw it',
      code: 'interface AgentListProps { error?: Error }',
      options: selectors,
      errors: [noLoadingProps],
    },
  ],
});

const hookRule = config.overrides?.find(override => override.files.includes('src/domains/**/hooks/**'))?.rules?.[
  'mastra/restricted-syntax'
];
if (!Array.isArray(hookRule)) throw new Error('src/domains/**/hooks/** has no mastra/restricted-syntax rule');
const [, ...hookSelectors] = hookRule;

tester.run('never-fetch in a domain hook', mastraPlugin.rules['restricted-syntax'], {
  valid: [
    {
      name: 'allows a UI hook from the domain',
      code: "import { useTracePanel } from './use-trace-panel';",
      options: hookSelectors,
    },
    {
      name: 'allows a hook only a host calls to build on another',
      code: "import { useHostedSavedViews } from './use-hosted-saved-views';",
      options: hookSelectors,
    },
    {
      name: "allows the metrics page's picks",
      code: "import { useMetricsQueryFilters } from '@mastra/react/hooks/metrics';",
      options: hookSelectors,
    },
  ],
  invalid: [
    {
      name: 'flags a data hook',
      code: "import { useAgents } from '@mastra/react/hooks/agents';",
      options: hookSelectors,
      errors: [neverFetch],
    },
    {
      name: "flags the domain's own data hook",
      code: "import { useDirectoryQuery } from './use-directory-query';",
      options: hookSelectors,
      errors: [neverFetch],
    },
    {
      name: 'flags fetch',
      code: "export const load = () => fetch('/api/audit');",
      options: hookSelectors,
      errors: [neverFetch],
    },
  ],
});
