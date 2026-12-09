import { describe, expect, it } from 'vitest';

import { allows, factoryAccess, isAdminRequest, isReadRequest } from './access.js';

describe('factoryAccess', () => {
  it('gives people what their role allows', () => {
    expect(factoryAccess({ roles: ['viewer'] })).toBe('read');
    expect(factoryAccess({ roles: ['member'] })).toBe('write');
    expect(factoryAccess({ roles: ['custom-role'] })).toBe('write');
    expect(factoryAccess({ roles: ['admin'] })).toBe('admin');
    expect(factoryAccess({ roles: ['owner'] })).toBe('admin');
    // The broadest role wins.
    expect(factoryAccess({ roles: ['viewer', 'member'] })).toBe('write');
    expect(factoryAccess({ roles: ['member', 'admin'] })).toBe('admin');
  });

  it("refuses a person whose sign-in couldn't say their role, rather than guessing", () => {
    expect(factoryAccess({ rolesReported: true })).toBeNull();
    expect(factoryAccess({ roles: [], rolesReported: true })).toBeNull();
    // A custom sign-in that never reports roles lets people work; its provider decides who's an admin.
    expect(factoryAccess({})).toBe('write');
  });

  it("makes a factory:write key a writer, an admin's a master key, and a factory:read key a reader", () => {
    for (const permissions of [['factory:write'], ['factory:*'], ['*'], ['factory:read', 'factory:write']]) {
      expect(factoryAccess({ apiKeyPermissions: permissions })).toBe('write');
      expect(factoryAccess({ apiKeyPermissions: permissions, roles: ['member'] })).toBe('write');
      // A key can't do more than the person who made it.
      expect(factoryAccess({ apiKeyPermissions: permissions, roles: ['admin'] })).toBe('admin');
      expect(factoryAccess({ apiKeyPermissions: permissions, roles: ['owner'] })).toBe('admin');
      expect(factoryAccess({ apiKeyPermissions: permissions, roles: ['viewer'] })).toBe('read');
    }
    expect(factoryAccess({ apiKeyPermissions: ['factory:read'], roles: ['owner'] })).toBe('read');
  });

  it('refuses a key not scoped to the Factory', () => {
    expect(factoryAccess({ apiKeyPermissions: [] })).toBeNull();
    expect(factoryAccess({ apiKeyPermissions: ['agents:read', 'datasets:write'] })).toBeNull();
    // Org-wide permissions don't reach into the Factory.
    expect(factoryAccess({ apiKeyPermissions: ['org:read', 'org:write', 'org:*'] })).toBeNull();
    // `factory:readonly` is not `factory:read`, and `fact*` is no wildcard.
    expect(factoryAccess({ apiKeyPermissions: ['factory:readonly', 'fact*'] })).toBeNull();
  });

  it('decides a key by its scope, not the role the Platform reports for its owner', () => {
    expect(factoryAccess({ roles: ['owner'], apiKeyPermissions: ['factory:read'] })).toBe('read');
    expect(factoryAccess({ roles: ['owner'], apiKeyPermissions: ['agents:read'] })).toBeNull();
  });
});

describe('allows', () => {
  it('ranks read below write below admin', () => {
    expect(allows('admin', 'write')).toBe(true);
    expect(allows('write', 'write')).toBe(true);
    expect(allows('write', 'admin')).toBe(false);
    expect(allows('read', 'write')).toBe(false);
    expect(allows(null, 'read')).toBe(false);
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

describe('isAdminRequest', () => {
  it("holds changes to the Factory's settings to admins", () => {
    for (const [method, path] of [
      ['POST', '/web/factory/projects'],
      ['PATCH', '/web/factory/projects/p1'],
      ['DELETE', '/web/factory/projects/p1'],
      ['PATCH', '/web/factory/projects/p1/environment'],
      ['POST', '/web/factory/projects/p1/environment/build'],
      ['PUT', '/web/factory/projects/p1/sandbox-envs/API_KEY'],
      ['DELETE', '/web/factory/projects/p1/sandbox-envs/API_KEY'],
      ['POST', '/web/factory/projects/p1/source-control-connections'],
      ['DELETE', '/web/factory/projects/p1/source-control-connections/c1'],
      ['POST', '/web/factory/projects/p1/source-control-connections/c1/repositories'],
      ['PATCH', '/web/factory/projects/p1/repositories/r1'],
      ['POST', '/web/source-control/projects/p1/settings'],
    ] as const) {
      expect(isAdminRequest(method, path), `${method} ${path}`).toBe(true);
    }
  });

  it('leaves looking at settings, working in the Factory and personal settings to everyone who writes', () => {
    for (const [method, path] of [
      ['GET', '/web/factory/projects/p1'],
      ['GET', '/web/factory/projects/p1/sandbox-envs'],
      ['POST', '/web/factory/projects/p1/work-items'],
      ['POST', '/api/agent-controller/factory/sessions'],
      ['PUT', '/web/config/default-model'],
      ['PUT', '/web/config/om/thresholds'],
    ] as const) {
      expect(isAdminRequest(method, path), `${method} ${path}`).toBe(false);
    }
  });
});
