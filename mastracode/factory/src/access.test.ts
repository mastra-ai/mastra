import { describe, expect, it } from 'vitest';

import { factoryAccess, isReadRequest } from './access.js';

describe('factoryAccess', () => {
  it('lets people and unscoped keys change things', () => {
    expect(factoryAccess({})).toBe('write');
    expect(factoryAccess({ roles: ['member'] })).toBe('write');
    expect(factoryAccess({ roles: ['admin'] })).toBe('write');
    expect(factoryAccess({ roles: ['custom-role'] })).toBe('write');
  });

  it('lets a viewer look but not change things', () => {
    expect(factoryAccess({ roles: ['viewer'] })).toBe('read');
    // A second, broader role wins.
    expect(factoryAccess({ roles: ['viewer', 'member'] })).toBe('write');
  });

  it('gives a scoped key what its permissions grant', () => {
    expect(factoryAccess({ scopedPermissions: ['factory:write'] })).toBe('write');
    expect(factoryAccess({ scopedPermissions: ['factory:read'] })).toBe('read');
    // Keys scoped before the Factory had permissions of its own.
    expect(factoryAccess({ scopedPermissions: ['org:write'] })).toBe('write');
    expect(factoryAccess({ scopedPermissions: ['org:read'] })).toBe('read');
    expect(factoryAccess({ scopedPermissions: ['factory:*'] })).toBe('write');
    expect(factoryAccess({ scopedPermissions: ['*'] })).toBe('write');
  });

  it('refuses a scoped key whose permissions grant nothing in the Factory', () => {
    expect(factoryAccess({ scopedPermissions: [] })).toBeNull();
    expect(factoryAccess({ scopedPermissions: ['agents:read', 'datasets:write'] })).toBeNull();
    // `factory:readonly` is not `factory:read`, and `fact*` is no wildcard.
    expect(factoryAccess({ scopedPermissions: ['factory:readonly', 'fact*'] })).toBeNull();
  });

  it('decides a key by its scope, not the member role the Platform reports for it', () => {
    expect(factoryAccess({ roles: ['member'], scopedPermissions: ['org:read'] })).toBe('read');
  });
});

describe('isReadRequest', () => {
  it('treats lookups as reads and other methods as writes', () => {
    expect(isReadRequest('GET', '/web/factory/projects/p1/work-items')).toBe(true);
    expect(isReadRequest('HEAD', '/web/factory/projects/p1')).toBe(true);
    expect(isReadRequest('POST', '/web/factory/projects/p1/work-items')).toBe(false);
    expect(isReadRequest('PATCH', '/web/factory/work-items/w1')).toBe(false);
    expect(isReadRequest('DELETE', '/web/factory/projects/p1')).toBe(false);
    expect(isReadRequest('POST', '/api/agent-controller/factory/sessions/s1/messages')).toBe(false);
  });

  it('lets a reader watch sessions and keep their own inbox', () => {
    expect(isReadRequest('POST', '/api/agent-controller/factory/sessions')).toBe(true);
    expect(isReadRequest('POST', '/web/factory/projects/p1/attention/decision/d1/0/read')).toBe(true);
    expect(isReadRequest('POST', '/web/factory/projects/p1/attention/read-all')).toBe(true);
    expect(isReadRequest('POST', '/web/factory/projects/p1/intake/dry-run')).toBe(true);
    expect(isReadRequest('POST', '/web/telemetry/activity')).toBe(true);
  });

  it("leaves the Factory's MCP endpoint to decide per tool, but not the built-in one", () => {
    expect(isReadRequest('POST', '/api/mcp', { factoryMcp: true })).toBe(true);
    expect(isReadRequest('POST', '/mcp', { factoryMcp: true })).toBe(true);
    expect(isReadRequest('POST', '/api/mcp')).toBe(false);
    expect(isReadRequest('POST', '/mcp', { factoryMcp: false })).toBe(false);
  });

  it('treats connecting GitHub or Linear as a change', () => {
    for (const path of [
      '/auth/github/connect',
      '/auth/github/callback',
      '/auth/linear/connect',
      '/auth/linear/callback',
    ]) {
      expect(isReadRequest('GET', path), path).toBe(false);
    }
    expect(isReadRequest('GET', '/auth/me')).toBe(true);
  });
});
