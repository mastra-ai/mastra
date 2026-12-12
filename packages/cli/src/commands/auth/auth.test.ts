import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

/* ------------------------------------------------------------------ */
/*  Mocks                                                              */
/* ------------------------------------------------------------------ */

const mockPlatformFetch = vi.fn();

vi.mock('./client.js', () => ({
  MASTRA_PLATFORM_API_URL: 'http://localhost:9999',
  createApiClient: vi.fn(() => ({
    GET: vi.fn(),
    POST: vi.fn(),
  })),
  authHeaders: vi.fn((token: string, orgId?: string) => {
    const h: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (orgId) h['x-organization-id'] = orgId;
    return h;
  }),
  platformFetch: (...args: unknown[]) => mockPlatformFetch(...args),
  throwApiError: (message: string, status: number, token: string, detail?: string) => {
    if (status === 401) {
      throw new Error(
        process.env.MASTRA_API_TOKEN && token === process.env.MASTRA_API_TOKEN
          ? 'MASTRA_API_TOKEN was rejected (401). Check that the token is valid and not revoked.'
          : 'Session expired. Run: mastra auth login',
      );
    }
    if (detail) throw new Error(detail);
    throw new Error(`${message}: ${status}`);
  },
}));

const mockGetToken = vi.fn().mockResolvedValue('test-token');
const mockLoadCredentials = vi.fn();
const mockGetCurrentOrgId = vi.fn().mockResolvedValue('org-1');
const mockSetCurrentOrgId = vi.fn().mockResolvedValue(undefined);
const mockClearCredentials = vi.fn().mockResolvedValue(undefined);
const mockVerifyToken = vi.fn().mockResolvedValue(false);
const mockTryRefreshToken = vi.fn().mockResolvedValue(null);
const mockIsInteractive = vi.fn().mockReturnValue(true);
const mockLogin = vi.fn().mockResolvedValue({
  token: 'new-token',
  user: { id: 'u1', email: 'user@test.com', firstName: 'A', lastName: 'B' },
  organizationId: 'org-1',
});

vi.mock('./credentials.js', () => ({
  getToken: mockGetToken,
  loadCredentials: mockLoadCredentials,
  getCurrentOrgId: mockGetCurrentOrgId,
  setCurrentOrgId: mockSetCurrentOrgId,
  clearCredentials: mockClearCredentials,
  verifyToken: mockVerifyToken,
  tryRefreshToken: mockTryRefreshToken,
  isInteractive: mockIsInteractive,
  login: mockLogin,
  LoginCancelledError: class LoginCancelledError extends Error {},
}));

const mockFetchOrgs = vi.fn();

vi.mock('./api.js', () => ({
  fetchOrgs: mockFetchOrgs,
}));

vi.mock('@clack/prompts', () => ({
  select: vi.fn(),
  isCancel: vi.fn(() => false),
  cancel: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
  mockGetToken.mockResolvedValue('test-token');
  mockGetCurrentOrgId.mockResolvedValue('org-1');
  mockVerifyToken.mockResolvedValue(false);
  mockTryRefreshToken.mockResolvedValue(null);
  mockIsInteractive.mockReturnValue(true);
  mockFetchOrgs.mockResolvedValue([
    { id: 'org-1', name: 'Test Org', role: 'admin', isCurrent: true },
    { id: 'org-2', name: 'Other Org', role: 'member', isCurrent: false },
  ]);
});

afterEach(() => {
  delete process.env.MASTRA_ORG_ID;
  delete process.env.MASTRA_API_TOKEN;
});

/* ------------------------------------------------------------------ */
/*  login / logout                                                     */
/* ------------------------------------------------------------------ */

describe('loginAction', () => {
  it('calls login() when no existing credentials', async () => {
    mockLoadCredentials.mockResolvedValue(null);
    const { loginAction } = await import('./login.js');
    await loginAction();
    expect(mockLogin).toHaveBeenCalled();
  });

  it('returns successfully when login is cancelled', async () => {
    mockLoadCredentials.mockResolvedValue(null);
    const { LoginCancelledError } = await import('./credentials.js');
    mockLogin.mockRejectedValueOnce(new LoginCancelledError());
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { loginAction } = await import('./login.js');

    await expect(loginAction()).resolves.toBeUndefined();
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('Login cancelled.'));
    spy.mockRestore();
  });

  it('skips login() and prints user when existing token is still valid', async () => {
    mockLoadCredentials.mockResolvedValue({
      token: 'tok',
      user: { id: 'u1', email: 'existing@test.com', firstName: 'A', lastName: 'B' },
      organizationId: 'org-1',
    });
    mockVerifyToken.mockResolvedValue(true);

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { loginAction } = await import('./login.js');
    await loginAction();

    expect(mockLogin).not.toHaveBeenCalled();
    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('Already logged in as existing@test.com');
    spy.mockRestore();
  });

  it('skips login() when refresh succeeds for an expired token', async () => {
    mockLoadCredentials.mockResolvedValue({
      token: 'expired',
      refreshToken: 'r',
      user: { id: 'u1', email: 'existing@test.com', firstName: 'A', lastName: 'B' },
      organizationId: 'org-1',
    });
    mockVerifyToken.mockResolvedValue(false);
    mockTryRefreshToken.mockResolvedValue('new-tok');
    mockIsInteractive.mockReturnValue(false);

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { loginAction } = await import('./login.js');
    await loginAction();

    expect(mockLogin).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('MASTRA_API_TOKEN'));
    spy.mockRestore();
    warnSpy.mockRestore();
  });

  it('falls back to login() when verify and refresh both fail', async () => {
    mockLoadCredentials.mockResolvedValue({
      token: 'expired',
      refreshToken: 'r',
      user: { id: 'u1', email: 'existing@test.com', firstName: 'A', lastName: 'B' },
      organizationId: 'org-1',
    });
    mockVerifyToken.mockResolvedValue(false);
    mockTryRefreshToken.mockResolvedValue(null);

    const { loginAction } = await import('./login.js');
    await loginAction();
    expect(mockLogin).toHaveBeenCalled();
  });

  describe('without an interactive terminal', () => {
    let warnSpy: ReturnType<typeof vi.spyOn>;
    let infoSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      mockIsInteractive.mockReturnValue(false);
      vi.stubEnv('MASTRA_API_TOKEN', '');
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    });

    function tokenHintCallIndex() {
      return warnSpy.mock.calls.findIndex(([message]) => String(message).includes('MASTRA_API_TOKEN'));
    }

    it('prints the MASTRA_API_TOKEN fallback before starting browser sign-in', async () => {
      mockLoadCredentials.mockResolvedValue(null);
      const { loginAction } = await import('./login.js');
      await loginAction();

      const hintIndex = tokenHintCallIndex();
      expect(hintIndex).toBeGreaterThanOrEqual(0);
      expect(warnSpy.mock.calls[hintIndex]![0]).toContain(
        'mastra auth tokens create <NAME> --permissions <PERMISSIONS>',
      );
      expect(warnSpy.mock.calls[hintIndex]![0]).toContain('MASTRA_ORG_ID');
      expect(warnSpy.mock.calls[hintIndex]![0]).toContain('mastra auth login');
      expect(mockLogin).toHaveBeenCalled();
      expect(warnSpy.mock.invocationCallOrder[hintIndex]).toBeLessThan(mockLogin.mock.invocationCallOrder[0]!);
    });

    it('does not print the fallback when saved credentials are still valid', async () => {
      mockLoadCredentials.mockResolvedValue({
        token: 'tok',
        user: { id: 'u1', email: 'existing@test.com', firstName: 'A', lastName: 'B' },
        organizationId: 'org-1',
      });
      mockVerifyToken.mockResolvedValue(true);
      const { loginAction } = await import('./login.js');
      await loginAction();

      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('Already logged in as existing@test.com'));
      expect(tokenHintCallIndex()).toBe(-1);
      expect(mockLogin).not.toHaveBeenCalled();
    });

    it('prints the fallback before login when the saved token is expired and cannot be refreshed', async () => {
      mockLoadCredentials.mockResolvedValue({
        token: 'expired',
        refreshToken: 'r',
        user: { id: 'u1', email: 'existing@test.com', firstName: 'A', lastName: 'B' },
        organizationId: 'org-1',
      });
      mockVerifyToken.mockResolvedValue(false);
      mockTryRefreshToken.mockResolvedValue(null);
      const { loginAction } = await import('./login.js');
      await loginAction();

      const hintIndex = tokenHintCallIndex();
      expect(hintIndex).toBeGreaterThanOrEqual(0);
      expect(warnSpy.mock.invocationCallOrder[hintIndex]).toBeLessThan(mockLogin.mock.invocationCallOrder[0]!);
    });

    describe('with MASTRA_API_TOKEN set', () => {
      beforeEach(() => {
        mockLoadCredentials.mockResolvedValue(null);
        vi.stubEnv('MASTRA_API_TOKEN', 'env-token');
      });

      it('skips browser sign-in when the token verifies and an organization resolves', async () => {
        mockVerifyToken.mockResolvedValue(true);
        mockGetCurrentOrgId.mockResolvedValue('org-env');
        const { loginAction } = await import('./login.js');
        await loginAction();

        expect(mockVerifyToken).toHaveBeenCalledWith('env-token');
        expect(mockLogin).not.toHaveBeenCalled();
        expect(tokenHintCallIndex()).toBe(-1);
        expect(infoSpy).toHaveBeenCalledWith(
          expect.stringContaining('Authenticated via MASTRA_API_TOKEN (org org-env)'),
        );
        expect(infoSpy).not.toHaveBeenCalledWith(expect.stringContaining('env-token'));
      });

      it('fails without browser sign-in when the token does not verify', async () => {
        mockVerifyToken.mockResolvedValue(false);
        const { loginAction } = await import('./login.js');

        await expect(loginAction()).rejects.toThrow(/MASTRA_API_TOKEN is set but could not be verified/);
        expect(mockLogin).not.toHaveBeenCalled();
        expect(mockGetCurrentOrgId).not.toHaveBeenCalled();
      });

      it('fails without browser sign-in when no organization resolves', async () => {
        mockVerifyToken.mockResolvedValue(true);
        mockGetCurrentOrgId.mockResolvedValue(null);
        const { loginAction } = await import('./login.js');

        await expect(loginAction()).rejects.toThrow(/no organization is selected\. Set MASTRA_ORG_ID/);
        expect(mockLogin).not.toHaveBeenCalled();
      });

      it('rejects an unverifiable token even when saved credentials are still valid', async () => {
        mockLoadCredentials.mockResolvedValue({
          token: 'saved-token',
          user: { id: 'u1', email: 'existing@test.com', firstName: 'A', lastName: 'B' },
          organizationId: 'org-1',
        });
        mockVerifyToken.mockImplementation(async (token: string) => token === 'saved-token');
        const { loginAction } = await import('./login.js');

        await expect(loginAction()).rejects.toThrow(/MASTRA_API_TOKEN is set but could not be verified/);
        expect(infoSpy).not.toHaveBeenCalledWith(expect.stringContaining('Already logged in'));
        expect(mockLogin).not.toHaveBeenCalled();
      });

      it('reports the env token, not saved credentials, when both are valid', async () => {
        mockLoadCredentials.mockResolvedValue({
          token: 'saved-token',
          user: { id: 'u1', email: 'existing@test.com', firstName: 'A', lastName: 'B' },
          organizationId: 'org-1',
        });
        mockVerifyToken.mockResolvedValue(true);
        mockGetCurrentOrgId.mockResolvedValue('org-env');
        const { loginAction } = await import('./login.js');
        await loginAction();

        expect(mockVerifyToken).toHaveBeenCalledWith('env-token');
        expect(infoSpy).toHaveBeenCalledWith(
          expect.stringContaining('Authenticated via MASTRA_API_TOKEN (org org-env)'),
        );
        expect(infoSpy).not.toHaveBeenCalledWith(expect.stringContaining('Already logged in'));
      });

      it('exits 1 through wrapAction when the token does not verify', async () => {
        mockVerifyToken.mockResolvedValue(false);
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          const { loginAction } = await import('./login.js');
          const { wrapAction } = await import('../utils.js');
          wrapAction(loginAction)();
          await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
          expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^Error: MASTRA_API_TOKEN is set/));
        } finally {
          exitSpy.mockRestore();
          errorSpy.mockRestore();
        }
      });
    });

    it('fails with the MASTRA_API_TOKEN fallback when browser sign-in does not complete', async () => {
      mockLoadCredentials.mockResolvedValue(null);
      const { LoginCancelledError } = await import('./credentials.js');
      mockLogin.mockRejectedValueOnce(new LoginCancelledError());
      const { loginAction } = await import('./login.js');

      await expect(loginAction()).rejects.toThrow(/MASTRA_API_TOKEN and MASTRA_ORG_ID/);
      expect(infoSpy).not.toHaveBeenCalledWith(expect.stringContaining('Login cancelled.'));
    });

    it('exits with status 1 and prints the fallback error when run as a CLI action', async () => {
      mockLoadCredentials.mockResolvedValue(null);
      const { LoginCancelledError } = await import('./credentials.js');
      mockLogin.mockRejectedValueOnce(new LoginCancelledError());
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { loginAction } = await import('./login.js');
      const { wrapAction } = await import('../utils.js');

      try {
        wrapAction(loginAction)();
        await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
        expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/^Error: .*MASTRA_API_TOKEN/));
      } finally {
        exitSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  it('does not print the fallback in an interactive terminal', async () => {
    mockLoadCredentials.mockResolvedValue(null);
    mockIsInteractive.mockReturnValue(true);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { loginAction } = await import('./login.js');
    await loginAction();

    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('MASTRA_API_TOKEN'));
    expect(mockLogin).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('logoutAction', () => {
  it('calls clearCredentials and logs message', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { logoutAction } = await import('./login.js');
    await logoutAction();

    expect(mockClearCredentials).toHaveBeenCalled();
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('Logged out'));
    spy.mockRestore();
  });
});

/* ------------------------------------------------------------------ */
/*  whoami                                                             */
/* ------------------------------------------------------------------ */

describe('whoamiAction', () => {
  it('displays user info when logged in', async () => {
    mockLoadCredentials.mockResolvedValue({
      token: 'tok',
      user: { id: 'u1', email: 'user@test.com', firstName: 'A', lastName: 'B' },
      organizationId: 'org-1',
    });

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { whoamiAction } = await import('./whoami.js');
    await whoamiAction();

    // Should display email and user ID
    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('user@test.com');
    expect(output).toContain('u1');
    spy.mockRestore();
  });

  it('exits with code 1 when not logged in', async () => {
    mockLoadCredentials.mockResolvedValue(null);

    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});

    const { whoamiAction } = await import('./whoami.js');
    await expect(whoamiAction()).rejects.toThrow('process.exit');

    expect(mockExit).toHaveBeenCalledWith(1);
    mockExit.mockRestore();
    spy.mockRestore();
  });

  it('shows env-based auth when MASTRA_API_TOKEN is set and verified', async () => {
    process.env.MASTRA_API_TOKEN = 'env-token';
    mockVerifyToken.mockResolvedValue(true);

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { whoamiAction } = await import('./whoami.js');
    await whoamiAction();

    expect(mockVerifyToken).toHaveBeenCalledWith('env-token');
    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('Authenticated via MASTRA_API_TOKEN');
    expect(output).toContain('org-1');
    spy.mockRestore();
  });

  it('fails when MASTRA_API_TOKEN is set but rejected', async () => {
    process.env.MASTRA_API_TOKEN = 'env-token';
    mockVerifyToken.mockResolvedValue(false);

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { whoamiAction } = await import('./whoami.js');
    await expect(whoamiAction()).rejects.toThrow(/MASTRA_API_TOKEN is set but could not be verified/);

    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).not.toContain('Authenticated');
    spy.mockRestore();
  });
});

/* ------------------------------------------------------------------ */
/*  orgs                                                               */
/* ------------------------------------------------------------------ */

describe('listOrgsAction', () => {
  it('lists organizations', async () => {
    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { listOrgsAction } = await import('./orgs.js');
    await listOrgsAction();

    expect(mockGetToken).toHaveBeenCalled();
    expect(mockFetchOrgs).toHaveBeenCalledWith('test-token');

    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('Test Org');
    expect(output).toContain('Other Org');
    spy.mockRestore();
  });

  it('shows message when no orgs exist', async () => {
    mockFetchOrgs.mockResolvedValue([]);

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { listOrgsAction } = await import('./orgs.js');
    await listOrgsAction();

    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('No organizations');
    spy.mockRestore();
  });
});

describe('switchOrgAction', () => {
  it('rejects when MASTRA_API_TOKEN is set', async () => {
    process.env.MASTRA_API_TOKEN = 'env-token';

    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { switchOrgAction } = await import('./orgs.js');
    await expect(switchOrgAction()).rejects.toThrow('process.exit');

    expect(mockExit).toHaveBeenCalledWith(1);
    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('MASTRA_API_TOKEN');
    mockExit.mockRestore();
    spy.mockRestore();
  });

  it('rejects when MASTRA_ORG_ID is set', async () => {
    process.env.MASTRA_ORG_ID = 'env-org';

    const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { switchOrgAction } = await import('./orgs.js');
    await expect(switchOrgAction()).rejects.toThrow('process.exit');

    expect(mockExit).toHaveBeenCalledWith(1);
    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('MASTRA_ORG_ID');
    mockExit.mockRestore();
    spy.mockRestore();
  });
});

/* ------------------------------------------------------------------ */
/*  tokens                                                             */
/* ------------------------------------------------------------------ */

describe('createTokenAction', () => {
  it('creates a token and displays the secret', async () => {
    mockPlatformFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          token: {
            id: 't1',
            name: 'ci-token',
            permissions: ['agents:read'],
            obfuscatedValue: 'msk_***',
            lastUsedAt: null,
            createdAt: '2025-01-01',
          },
          secret: 'msk_secret_value',
        }),
    });

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { createTokenAction } = await import('./tokens.js');
    await createTokenAction('ci-token', { permissions: ['agents:read'] });

    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('ci-token');
    expect(output).toContain('msk_secret_value');
    expect(output).toContain('will not be shown again');
    spy.mockRestore();
  });

  it('throws when no org selected', async () => {
    mockGetCurrentOrgId.mockResolvedValue(null);
    delete process.env.MASTRA_ORG_ID;

    const { createTokenAction } = await import('./tokens.js');
    await expect(createTokenAction('test', { permissions: ['agents:read'] })).rejects.toThrow(
      'No organization selected',
    );
  });
});

describe('listTokensAction', () => {
  it('lists tokens', async () => {
    mockPlatformFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          tokens: [
            { id: 't1', name: 'ci-token', obfuscatedValue: 'msk_***abc', lastUsedAt: null, createdAt: '2025-01-01' },
          ],
        }),
    });

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { listTokensAction } = await import('./tokens.js');
    await listTokensAction();

    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('ci-token');
    expect(output).toContain('msk_***abc');
    spy.mockRestore();
  });

  it('shows message when no tokens exist', async () => {
    mockPlatformFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ tokens: [] }),
    });

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { listTokensAction } = await import('./tokens.js');
    await listTokensAction();

    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('No tokens');
    spy.mockRestore();
  });
});

describe('revokeTokenAction', () => {
  it('revokes a token', async () => {
    mockPlatformFetch.mockResolvedValueOnce({ ok: true });

    const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { revokeTokenAction } = await import('./tokens.js');
    await revokeTokenAction('token-123');

    const output = spy.mock.calls.map(c => c[0]).join('\n');
    expect(output).toContain('token-123');
    expect(output).toContain('revoked');
    spy.mockRestore();
  });

  it('throws on failed revocation', async () => {
    mockPlatformFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.resolve('not found'),
    });

    const { revokeTokenAction } = await import('./tokens.js');
    await expect(revokeTokenAction('bad-id')).rejects.toThrow('not found');
  });
});
