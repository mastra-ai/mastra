/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import type { Vault } from '@internal/auth/vault';

/** Request-context key holding the vault session token for the current run. */
export const VAULT_TOKEN_KEY = 'mastra__vaultToken';

/** `fetch` that runs through the vault: the matching grant's credential is attached, the secret never surfaces. */
export interface VaultClient {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

/** Binds a vault to a token lookup. The token is read per call so sessions started mid-run are picked up. */
export function createVaultClient(vault: Vault, getToken: () => string | null | undefined): VaultClient {
  return {
    fetch: (input, init) => vault.fetch(getToken(), new Request(input, init)),
  };
}
