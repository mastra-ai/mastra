import { describe, expect, it } from 'vitest';
import {
  agentAuthDiscoveryRoutes,
  authorizationServerMetadataPath,
  buildAuthorizationServerMetadata,
  buildClientMetadata,
} from './discovery';

const options = {
  baseUrl: 'https://api.example.com',
  serviceName: 'Acme',
  authorizationServers: ['https://auth.example.com'],
};

describe('agent auth discovery metadata', () => {
  it('derives the RFC 8414 well-known path from the issuer', () => {
    expect(authorizationServerMetadataPath('https://auth.example.com')).toBe('/.well-known/oauth-authorization-server');
    expect(authorizationServerMetadataPath('https://auth.example.com/')).toBe(
      '/.well-known/oauth-authorization-server',
    );
    expect(authorizationServerMetadataPath('https://auth.example.com/tenant/a')).toBe(
      '/.well-known/oauth-authorization-server/tenant/a',
    );
    expect(() => authorizationServerMetadataPath('not a url')).toThrow(/absolute URL/);
    expect(() => authorizationServerMetadataPath('https://auth.example.com/?q=1')).toThrow(/query/);
  });

  it('trims trailing slashes from the issuer path in linear time', () => {
    expect(authorizationServerMetadataPath('https://auth.example.com/tenant///')).toBe(
      '/.well-known/oauth-authorization-server/tenant',
    );
    const path = `${'/'.repeat(100_000)}x`;
    const start = performance.now();
    expect(authorizationServerMetadataPath(`https://auth.example.com${path}`)).toBe(
      `/.well-known/oauth-authorization-server${path}`,
    );
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('always advertises response_types_supported', () => {
    const metadata = buildAuthorizationServerMetadata({
      ...options,
      authorizationServerMetadata: {
        issuer: 'https://auth.example.com/tenant',
        tokenEndpoint: 'https://auth.example.com/tenant/token',
      },
    });

    expect(metadata?.response_types_supported).toEqual([]);
    expect(metadata?.grant_types_supported).toEqual(['urn:ietf:params:oauth:grant-type:jwt-bearer']);
    metadata?.grant_types_supported?.push('authorization_code');

    const next = buildAuthorizationServerMetadata({
      ...options,
      authorizationServerMetadata: {
        issuer: 'https://auth.example.com/tenant',
        tokenEndpoint: 'https://auth.example.com/tenant/token',
      },
    });
    expect(next?.grant_types_supported).toEqual(['urn:ietf:params:oauth:grant-type:jwt-bearer']);
  });

  it('publishes an explicit grant list unchanged', () => {
    const metadata = buildAuthorizationServerMetadata({
      ...options,
      authorizationServerMetadata: {
        issuer: 'https://auth.example.com',
        tokenEndpoint: 'https://auth.example.com/token',
        grantTypesSupported: ['client_credentials'],
      },
    });

    expect(metadata?.grant_types_supported).toEqual(['client_credentials']);
  });

  it('omits client_credentials when the client is unauthenticated', () => {
    const unauthenticated = buildClientMetadata(options, { id: 'support' });
    expect(unauthenticated.grant_types).toEqual(['urn:ietf:params:oauth:grant-type:jwt-bearer']);
    expect(unauthenticated.token_endpoint_auth_method).toBe('none');

    const authenticated = buildClientMetadata(
      { ...options, agentJwksUri: 'https://api.example.com/jwks' },
      { id: 'support' },
    );
    expect(authenticated.grant_types).toContain('client_credentials');
    expect(authenticated.token_endpoint_auth_method).toBe('private_key_jwt');
  });

  it('registers the issuer-path well-known route', () => {
    const routes = agentAuthDiscoveryRoutes({
      ...options,
      authorizationServerMetadata: {
        issuer: 'https://auth.example.com/tenant',
        tokenEndpoint: 'https://auth.example.com/tenant/token',
      },
    });

    expect(routes.map(route => route.path)).toContain('/.well-known/oauth-authorization-server/tenant');
  });
});
