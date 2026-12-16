/** @license Mastra Enterprise License - see ee/LICENSE */
/** Sandboxes hold this in place of a real GitHub token (`ghp_placeholder…`). */
export const GITHUB_TOKEN_PLACEHOLDER_PREFIX = 'ghp_placeholder';

/** Lets `gh` start without a real token; the vault swaps in the real one. */
export const VAULT_GITHUB_TOKEN_PLACEHOLDER = `${GITHUB_TOKEN_PLACEHOLDER_PREFIX}${'0'.repeat(25)}`;

const GIT_REPO = '[A-Za-z0-9-]+\\/[A-Za-z0-9_.-]+';
const GIT_SERVICES = ['git-upload-pack', 'git-receive-pack'] as const;

export const githubVaultRoutes = {
  git: '/v1/vault/git/',
  api: '/api/v3/',
  graphql: '/api/graphql',
  cli: {
    stripEnv: ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'],
    env: {
      GH_HOST: '{vaultHost}',
      GH_TOKEN: VAULT_GITHUB_TOKEN_PLACEHOLDER,
      GH_ENTERPRISE_TOKEN: VAULT_GITHUB_TOKEN_PLACEHOLDER,
      GH_PROMPT_DISABLED: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
    gitConfig: [{ key: 'url.https://{vaultHost}/v1/vault/git/.insteadOf', value: 'https://github.com/' }],
  },
  gitAllow: [
    {
      method: 'GET',
      path: `^${GIT_REPO}\\/info\\/refs$`,
      query: { service: GIT_SERVICES },
    },
    { method: 'POST', path: `^${GIT_REPO}\\/(git-upload-pack|git-receive-pack)$` },
  ],
};

/** For a dedicated proxy origin with sandbox authentication injected at egress. */
export function githubVaultCliEnv({ proxyUrl }: { proxyUrl: string }): Record<string, string> {
  const url = new URL(proxyUrl);
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('GitHub CLI requires an HTTPS Vault proxy');
  const { env, gitConfig } = githubVaultRoutes.cli;
  const git = gitConfig[0]!;
  return {
    ...env,
    GH_HOST: url.host,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: git.key.replace('{vaultHost}', url.host),
    GIT_CONFIG_VALUE_0: git.value,
  };
}
