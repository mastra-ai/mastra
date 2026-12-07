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
  ],
});
