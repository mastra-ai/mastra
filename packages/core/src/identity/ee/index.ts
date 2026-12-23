/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
export * from '@internal/auth/identity';
export {
  agentAuthDiscoveryRoutes,
  agentAuthWWWAuthenticate,
  agentClientId,
  buildAuthorizationServerMetadata,
  buildClientMetadata,
  buildProtectedResourceMetadata,
  authorizationServerMetadataPath,
  renderAuthMd,
  AUTH_MD_PATH,
  AUTHORIZATION_SERVER_PATH,
  PROTECTED_RESOURCE_PATH,
} from './discovery';
export type { AgentAuthDiscoveryOptions } from './discovery';
