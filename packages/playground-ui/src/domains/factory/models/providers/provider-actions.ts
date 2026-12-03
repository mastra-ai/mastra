import type {
  CheckCustomProviderBody,
  CustomProviderCheckResponse,
  CustomProviderInfo,
  OAuthStartResponse,
  SaveCustomProviderBody,
} from '@mastra/client-js';
import type {
  CancelProviderOAuthArgs,
  RemoveCustomProviderArgs,
  RemoveProviderAccountArgs,
  RemoveProviderKeyArgs,
  RenameProviderAccountArgs,
  SaveProviderKeyArgs,
  SignOutProviderOAuthArgs,
  StartProviderOAuthArgs,
} from '@mastra/react/hooks/factory';

import type { ProviderOAuthActions } from '../provider-oauth-dialog';

/**
 * The provider credential writes, each a promise the component tracks for its own pending and failure state.
 * `useProviderCredentialActions()` from `@mastra/react/hooks/factory` returns them.
 */
export interface ProviderCredentialActions {
  startOAuth: (args: StartProviderOAuthArgs) => Promise<OAuthStartResponse>;
  completeOAuth: ProviderOAuthActions['complete'];
  pollOAuth: ProviderOAuthActions['poll'];
  cancelOAuth: (args: CancelProviderOAuthArgs) => Promise<unknown>;
  connectGateway: (args: { scope?: 'user' | 'org' }) => Promise<unknown>;
  saveKey: (args: SaveProviderKeyArgs) => Promise<unknown>;
  removeKey: (args: RemoveProviderKeyArgs) => Promise<unknown>;
  signOut: (args: SignOutProviderOAuthArgs) => Promise<unknown>;
  removeAccount: (args: RemoveProviderAccountArgs) => Promise<unknown>;
  renameAccount: (args: RenameProviderAccountArgs) => Promise<unknown>;
}

/**
 * The custom endpoint writes. `check` resolves a failing connection test as data and rejects only a refused request;
 * `save` with `check: true` rejects with the failure (read it with `saveCheckFailure`).
 * `useCustomProviderActions()` from `@mastra/react/hooks/factory` returns them.
 */
export interface CustomProviderActions {
  save: (body: SaveCustomProviderBody) => Promise<{ provider: CustomProviderInfo }>;
  check: (body: CheckCustomProviderBody) => Promise<CustomProviderCheckResponse>;
  remove: (args: RemoveCustomProviderArgs) => Promise<unknown>;
}
