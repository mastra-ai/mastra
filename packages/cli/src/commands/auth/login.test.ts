import { spawn } from 'node:child_process';
import http from 'node:http';
import { select } from '@clack/prompts';
import { describe, expect, it, vi, beforeEach } from 'vitest';

// Stub out side-effects so login() doesn't open a browser or write to disk.
vi.mock('@clack/prompts', () => ({
  select: vi.fn(),
  isCancel: () => false,
}));

vi.mock('./client.js', () => ({
  MASTRA_PLATFORM_API_URL: 'http://localhost:0',
  createApiClient: vi.fn(),
}));

vi.mock('node:fs/promises', async importOriginal => {
  const original = (await importOriginal()) as Record<string, unknown>;
  return {
    ...original,
    rename: vi.fn().mockResolvedValue(undefined),
    chmod: vi.fn().mockResolvedValue(undefined),
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockRejectedValue(new Error('ENOENT')),
    unlink: vi.fn().mockResolvedValue(undefined),
  };
});

// Prevent openBrowser from actually opening anything.
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => ({ once: vi.fn(), unref: vi.fn() })),
}));

const spawnMock = vi.mocked(spawn);
const selectMock = vi.mocked(select);

/** Extract the URL that openBrowser passed to spawn. */
function extractUrl(index = 0): string {
  const urls = spawnMock.mock.calls.flatMap(call => {
    const wslUrl = call[2]?.env?.MASTRA_OPEN_URL;
    if (wslUrl) return [wslUrl];
    const args = call[1];
    return args?.filter(arg => arg.includes('cli_port=')) ?? [];
  });
  const url = urls[index];
  if (url) return url;
  throw new Error('Could not find login URL in spawn calls');
}

/** Extract the port from the openBrowser URL. */
function extractPort(index = 0): number {
  const url = extractUrl(index);
  const match = url.match(/cli_port=(\d+)/);
  if (match) return Number(match[1]);
  throw new Error('Could not find cli_port in URL');
}

/** Extract the state nonce from the openBrowser URL. */
function extractState(index = 0): string {
  const url = extractUrl(index);
  const match = url.match(/state=([a-f0-9]+)/);
  if (match) return match[1];
  throw new Error('Could not find state in URL');
}

/** Send a simulated OAuth callback to the login server. */
function sendCallback(port: number, params: Record<string, string>): Promise<{ status: number; body: string }> {
  const qs = new URLSearchParams(params).toString();
  return new Promise((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${port}/callback?${qs}`, res => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      })
      .on('error', reject);
  });
}

const validParams = {
  token: 'test-token',
  refresh_token: 'test-refresh',
  user: encodeURIComponent(JSON.stringify({ id: 'u1', email: 'test@test.com', firstName: 'A', lastName: 'B' })),
  org: 'org-1',
};

function mockTerminal(isTTY = true) {
  vi.stubEnv('CI', '');
  const isTTYDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const stdoutIsTTYDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const setRawModeDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');
  const setRawMode = vi.fn().mockReturnValue(process.stdin);
  Object.defineProperties(process.stdin, {
    isTTY: { configurable: true, value: isTTY },
    setRawMode: { configurable: true, value: setRawMode },
  });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: isTTY });
  vi.spyOn(process.stdin, 'isPaused').mockReturnValue(true);
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);

  return {
    setRawMode,
    restore() {
      vi.unstubAllEnvs();
      if (isTTYDescriptor) Object.defineProperty(process.stdin, 'isTTY', isTTYDescriptor);
      else Reflect.deleteProperty(process.stdin, 'isTTY');
      if (stdoutIsTTYDescriptor) Object.defineProperty(process.stdout, 'isTTY', stdoutIsTTYDescriptor);
      else Reflect.deleteProperty(process.stdout, 'isTTY');
      if (setRawModeDescriptor) Object.defineProperty(process.stdin, 'setRawMode', setRawModeDescriptor);
      else Reflect.deleteProperty(process.stdin, 'setRawMode');
    },
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  // Reset the module cache so the dynamic import picks up vi.mock factories.
  // Without this, isolate:false lets a cached credentials.js bypass the mocks.
  vi.resetModules();
  spawnMock.mockReset();
  selectMock.mockReset();
});

describe('login() server lifecycle', () => {
  it('returns credentials after a valid callback', async () => {
    const { login } = await import('./credentials.js');

    const loginPromise = login();

    // Wait for the server to start and openBrowser to be called.
    await vi.waitFor(
      () => {
        extractPort();
      },
      { timeout: 5000 },
    );
    const port = extractPort();
    const state = extractState();
    expect(state).toMatch(/^[a-f0-9]{32}$/);

    await sendCallback(port, { ...validParams, state });

    const creds = await loginPromise;
    expect(creds.token).toBe('test-token');
    expect(creds.user.email).toBe('test@test.com');
    expect(creds.organizationId).toBe('org-1');
  });

  it.each([
    { options: undefined, expected: 'mastra-cli' },
    { options: { source: 'create-mastra' as const }, expected: 'create-mastra' },
    { options: { source: 'mastra-cli-create' as const }, expected: 'mastra-cli-create' },
    { options: { source: 'create-factory' as const }, expected: 'create-factory' },
  ])('sends source=$expected in the login URL', async ({ options, expected }) => {
    const { login } = await import('./credentials.js');

    const loginPromise = login(undefined, options);

    await vi.waitFor(
      () => {
        extractPort();
      },
      { timeout: 5000 },
    );
    expect(extractUrl()).toMatch(
      new RegExp(`/v1/auth/login\\?product=cli&cli_port=\\d+&state=[a-f0-9]{32}&source=${expected}$`),
    );

    await sendCallback(extractPort(), { ...validParams, state: extractState() });
    await loginPromise;
  });

  it('closes all connections so the process can exit', async () => {
    const { login } = await import('./credentials.js');

    const loginPromise = login();

    await vi.waitFor(
      () => {
        extractPort();
      },
      { timeout: 5000 },
    );
    const port = extractPort();
    const state = extractState();

    const response = await sendCallback(port, { ...validParams, state });
    await loginPromise;

    expect(response.body).toContain('Logged in!');

    // The server should no longer be listening — new connections should fail.
    await expect(
      new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/`, resolve);
        req.on('error', reject);
      }),
    ).rejects.toThrow();
  });

  it('closes the callback server when login is aborted', async () => {
    const { login } = await import('./credentials.js');
    const controller = new AbortController();
    const loginPromise = login(controller.signal);

    await vi.waitFor(
      () => {
        extractPort();
      },
      { timeout: 5000 },
    );
    const port = extractPort();
    controller.abort();

    await expect(loginPromise).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/`, resolve);
        req.on('error', reject);
      }),
    ).rejects.toThrow();
  });

  it.each(['x', 'h'])('skips login when a key is pressed (%s)', async key => {
    const stdin = mockTerminal();
    try {
      const { login, LoginCancelledError } = await import('./credentials.js');
      const loginPromise = login(undefined, { skipOnInput: true });

      await vi.waitFor(
        () => {
          extractPort();
        },
        { timeout: 5000 },
      );
      process.stdin.emit('data', Buffer.from(key));

      await expect(loginPromise).rejects.toBeInstanceOf(LoginCancelledError);
      expect(stdin.setRawMode).toHaveBeenNthCalledWith(1, true);
      expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
      expect(console.info).toHaveBeenCalledWith(expect.stringContaining('Press any key to skip'));
    } finally {
      stdin.restore();
    }
  });

  it.each([{ skipOnInput: false }, { skipOnInput: true }])(
    'signs in from a callback URL pasted into the terminal (skipOnInput: $skipOnInput)',
    async ({ skipOnInput }) => {
      const terminal = mockTerminal();
      try {
        const { login } = await import('./credentials.js');
        const loginPromise = login(undefined, { skipOnInput });

        await vi.waitFor(
          () => {
            extractPort();
          },
          { timeout: 5000 },
        );
        // A browser on another machine lands on this URL but can't load it.
        const qs = new URLSearchParams({ ...validParams, state: extractState() }).toString();
        const callbackUrl = `http://localhost:${extractPort()}/callback?${qs}`;
        // Terminals may deliver a long paste in several chunks.
        process.stdin.emit('data', Buffer.from(callbackUrl.slice(0, 20)));
        process.stdin.emit('data', Buffer.from(`${callbackUrl.slice(20)}\r`));

        await expect(loginPromise).resolves.toMatchObject({ token: 'test-token', organizationId: 'org-1' });
        expect(terminal.setRawMode).toHaveBeenLastCalledWith(false);
        // A stdin left flowing would keep `mastra auth login` from exiting.
        expect(process.stdin.pause).toHaveBeenCalled();
      } finally {
        terminal.restore();
      }
    },
  );

  it('keeps a paste split before the full scheme when there is no skip key', async () => {
    const terminal = mockTerminal();
    try {
      const { login } = await import('./credentials.js');
      const loginPromise = login();

      await vi.waitFor(
        () => {
          extractPort();
        },
        { timeout: 5000 },
      );
      const qs = new URLSearchParams({ ...validParams, state: extractState() }).toString();
      const callbackUrl = `http://localhost:${extractPort()}/callback?${qs}`;
      process.stdin.emit('data', Buffer.from(callbackUrl.slice(0, 2)));
      process.stdin.emit('data', Buffer.from(`${callbackUrl.slice(2)}\r`));

      await expect(loginPromise).resolves.toMatchObject({ token: 'test-token' });
    } finally {
      terminal.restore();
    }
  });

  it('shows the hint for other input when there is no skip key', async () => {
    const terminal = mockTerminal();
    try {
      const { login } = await import('./credentials.js');
      const loginPromise = login();

      await vi.waitFor(
        () => {
          extractPort();
        },
        { timeout: 5000 },
      );
      // e.g. a URL copied without its scheme
      process.stdin.emit('data', Buffer.from(`localhost:${extractPort()}/callback\r`));
      expect(console.info).toHaveBeenCalledWith(expect.stringContaining("doesn't look like the sign-in address"));

      await sendCallback(extractPort(), { ...validParams, state: extractState() });
      await expect(loginPromise).resolves.toMatchObject({ token: 'test-token' });
    } finally {
      terminal.restore();
    }
  });

  it('fails with the Platform error when the pasted callback carries one', async () => {
    const terminal = mockTerminal();
    try {
      const { login } = await import('./credentials.js');
      const loginPromise = login(undefined, { skipOnInput: true });

      await vi.waitFor(
        () => {
          extractPort();
        },
        { timeout: 5000 },
      );
      // Platform's redirect when the account's email domain is rejected.
      const qs = new URLSearchParams({
        error: 'email_domain_not_allowed',
        error_description: 'Email domain not allowed',
        state: extractState(),
      }).toString();
      process.stdin.emit('data', Buffer.from(`http://localhost:${extractPort()}/callback?${qs}\r`));

      await expect(loginPromise).rejects.toThrow('Sign-in failed: Email domain not allowed.');
    } finally {
      terminal.restore();
    }
  });

  it('fails with the Platform error when the callback server receives one', async () => {
    const { login } = await import('./credentials.js');
    const loginPromise = login();
    const rejection = expect(loginPromise).rejects.toThrow('Sign-in failed: Single sign-on is required.');

    await vi.waitFor(
      () => {
        extractPort();
      },
      { timeout: 5000 },
    );
    const response = await sendCallback(extractPort(), {
      error: 'sso_required',
      error_description: 'Single sign-on is required',
      state: extractState(),
    });

    expect(response.status).toBe(400);
    expect(response.body).toContain('Single sign-on is required. Close this tab and return to the terminal.');
    await rejection;
  });

  it('keeps waiting when the pasted URL is not a valid callback', async () => {
    const terminal = mockTerminal();
    try {
      const { login } = await import('./credentials.js');
      const loginPromise = login(undefined, { skipOnInput: true });

      await vi.waitFor(
        () => {
          extractPort();
        },
        { timeout: 5000 },
      );
      const qs = new URLSearchParams({ ...validParams, state: 'wrong-state' }).toString();
      process.stdin.emit('data', Buffer.from(`http://localhost:${extractPort()}/callback?${qs}\r`));
      expect(console.info).toHaveBeenCalledWith(expect.stringContaining("doesn't look like the sign-in address"));

      await sendCallback(extractPort(), { ...validParams, state: extractState() });
      await expect(loginPromise).resolves.toMatchObject({ token: 'test-token' });
    } finally {
      terminal.restore();
    }
  });

  it('forwards Ctrl+C as SIGINT instead of treating it as a skip key', async () => {
    const stdin = mockTerminal();
    const controller = new AbortController();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      controller.abort();
      return true;
    });
    try {
      const { login } = await import('./credentials.js');
      const loginPromise = login(controller.signal, { skipOnInput: true });

      await vi.waitFor(
        () => {
          extractPort();
        },
        { timeout: 5000 },
      );
      process.stdin.emit('data', Buffer.from([3]));

      await expect(loginPromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    } finally {
      stdin.restore();
    }
  });

  it('retries with a fresh callback server after login times out', async () => {
    const terminal = mockTerminal();
    try {
      selectMock.mockResolvedValueOnce('retry');
      const { login } = await import('./credentials.js');
      const loginPromise = login(undefined, { timeoutMs: 1000 });

      await vi.waitFor(() => expect(selectMock).toHaveBeenCalledOnce(), { timeout: 5000 });
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2), { timeout: 5000 });

      await sendCallback(extractPort(1), { ...validParams, state: extractState(1) });

      await expect(loginPromise).resolves.toMatchObject({ token: 'test-token' });
    } finally {
      terminal.restore();
    }
  });

  it('offers to cancel a standalone login after it times out', async () => {
    const terminal = mockTerminal();
    try {
      selectMock.mockResolvedValueOnce('cancel');
      const { login, LoginCancelledError } = await import('./credentials.js');

      await expect(login(undefined, { timeoutMs: 10 })).rejects.toBeInstanceOf(LoginCancelledError);
      expect(selectMock).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.arrayContaining([expect.objectContaining({ value: 'cancel', label: 'Cancel login' })]),
        }),
      );
    } finally {
      terminal.restore();
    }
  });

  it('offers to skip platform setup after it times out during project creation', async () => {
    const terminal = mockTerminal();
    try {
      selectMock.mockResolvedValueOnce('skip');
      const { login, LoginCancelledError } = await import('./credentials.js');

      await expect(login(undefined, { skipOnInput: true, timeoutMs: 10 })).rejects.toBeInstanceOf(LoginCancelledError);
      expect(selectMock).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.arrayContaining([expect.objectContaining({ value: 'skip', label: 'Skip platform setup' })]),
        }),
      );
    } finally {
      terminal.restore();
    }
  });

  it('cancels a timed-out login without prompting in a non-interactive terminal', async () => {
    const terminal = mockTerminal(false);
    try {
      const { login, LoginCancelledError } = await import('./credentials.js');

      await expect(login(undefined, { timeoutMs: 10 })).rejects.toBeInstanceOf(LoginCancelledError);
      expect(selectMock).not.toHaveBeenCalled();
    } finally {
      terminal.restore();
    }
  });

  it('cancels a timed-out login without prompting in CI with TTY streams', async () => {
    const terminal = mockTerminal();
    vi.stubEnv('CI', 'true');
    try {
      const { login, LoginCancelledError } = await import('./credentials.js');

      await expect(login(undefined, { timeoutMs: 10 })).rejects.toBeInstanceOf(LoginCancelledError);
      expect(selectMock).not.toHaveBeenCalled();
    } finally {
      terminal.restore();
    }
  });

  it('returns 400 when callback params are missing', async () => {
    const { login } = await import('./credentials.js');

    const loginPromise = login();

    await vi.waitFor(
      () => {
        extractPort();
      },
      { timeout: 5000 },
    );
    const port = extractPort();
    const state = extractState();

    // Send callback with missing params (no state = rejected too)
    const response = await sendCallback(port, { token: 'tok' });
    expect(response.status).toBe(400);
    expect(response.body).toContain('Login failed');

    // A user that isn't an object would crash later when reading its email.
    const nullUser = await sendCallback(port, { ...validParams, user: 'null', state });
    expect(nullUser.status).toBe(400);

    // Server should still be listening (waiting for a valid callback).
    // Clean up by sending a valid callback.
    await sendCallback(port, { ...validParams, state });
    await loginPromise;
  });
});

it('allows sign-in recovery when refreshed credentials cannot be saved', async () => {
  const { readFile, writeFile } = await import('node:fs/promises');
  const { tryRefreshToken } = await import('./credentials.js');
  const creds = {
    token: 'old',
    refreshToken: 'old-refresh',
    user: { id: 'user', email: 'test@example.com', firstName: null, lastName: null },
    organizationId: 'org',
  };
  vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify(creds));
  vi.mocked(writeFile).mockRejectedValueOnce(new Error('EACCES'));
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({ accessToken: 'new', refreshToken: 'new-refresh' }),
  );
  await expect(tryRefreshToken(creds)).resolves.toBeNull();
  expect(writeFile).toHaveBeenCalled();
  expect(creds.token).toBe('old');
});
