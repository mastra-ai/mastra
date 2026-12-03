import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectNameMismatchWarning, warnOnProjectNameMismatch } from './name-mismatch.js';

const projects = [{ id: 'proj-1', name: 'platform-name', slug: 'platform-name', organizationId: 'org-1' }];
const target = { projectId: 'proj-1', configFile: '.mastra-project.json' };

describe('projectNameMismatchWarning', () => {
  it('points to a rename command that targets this project and config', () => {
    const warning = projectNameMismatchWarning('local-name', 'platform-name', target);
    expect(warning).toContain('"local-name"');
    expect(warning).toContain('"platform-name"');
    expect(warning).toContain('mastra project rename --project=proj-1 --config=.mastra-project.json -- local-name');
  });

  it('puts a dash-prefixed name after --, so it is not read as an option', () => {
    const warning = projectNameMismatchWarning('-beta', 'platform-name', target);
    expect(warning).toMatch(/--config=\.mastra-project\.json -- -beta$/);
  });

  it('quotes a config path the shell would split', () => {
    const warning = projectNameMismatchWarning('local-name', 'platform-name', {
      projectId: 'proj-1',
      configFile: "configs/staging project's.json",
    });
    expect(warning).toContain(`--config='configs/staging project'\\''s.json' -- local-name`);
  });

  it('quotes a committed name with shell metacharacters as data', () => {
    const hostile = "x\"; $(touch pwned) `id` 'q'";
    const warning = projectNameMismatchWarning(hostile, 'platform-name', target);
    expect(warning).toContain(`-- 'x"; $(touch pwned) \`id\` '\\''q'\\'''`);
  });

  it('strips control characters and suggests no command for such a name', () => {
    const warning = projectNameMismatchWarning('evil\u001b[2Jname', 'platform\u0007-name', target);
    expect(warning).toContain('names the project "evil[2Jname", but on the platform it\'s "platform-name"');
    // oxlint-disable-next-line no-control-regex
    expect(warning).not.toMatch(/[\u0000-\u001f]/);
    expect(warning).not.toContain('mastra project rename');
  });

  it('is null when the names match or there is no local name', () => {
    expect(projectNameMismatchWarning('same', 'same', target)).toBeNull();
    expect(projectNameMismatchWarning(undefined, 'same', target)).toBeNull();
  });
});

describe('warnOnProjectNameMismatch', () => {
  const linked = { projectId: 'proj-1', projectName: 'local-name' };
  const base = { token: 't', orgId: 'org-1', projectId: 'proj-1', projectConfig: linked, targetDir: process.cwd() };

  afterEach(() => vi.restoreAllMocks());

  it("warns for the linked project and returns the platform's name", async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    const name = await warnOnProjectNameMismatch({ ...base, fetchProjectList: async () => projects });

    expect(name).toBe('platform-name');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('mastra project rename --project=proj-1 --config=.mastra-project.json -- local-name'),
    );
  });

  it('names the config of the deployed directory, relative to where the deploy ran', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    await warnOnProjectNameMismatch({
      ...base,
      targetDir: join(process.cwd(), 'apps', 'weather'),
      fetchProjectList: async () => projects,
    });
    await warnOnProjectNameMismatch({
      ...base,
      targetDir: join(process.cwd(), 'apps', 'weather'),
      configFile: 'staging.json',
      fetchProjectList: async () => projects,
    });

    expect(warn).toHaveBeenNthCalledWith(1, expect.stringContaining('--config=apps/weather/.mastra-project.json --'));
    expect(warn).toHaveBeenNthCalledWith(2, expect.stringContaining('--config=apps/weather/staging.json --'));
  });

  it('says nothing when the names match', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    await warnOnProjectNameMismatch({
      ...base,
      projectConfig: { projectId: 'proj-1', projectName: 'platform-name' },
      fetchProjectList: async () => projects,
    });

    expect(warn).not.toHaveBeenCalled();
  });

  it("doesn't look anything up for a project the config doesn't link", async () => {
    const fetchProjectList = vi.fn(async () => projects);

    const name = await warnOnProjectNameMismatch({
      ...base,
      projectConfig: { projectId: 'proj-other', projectName: 'local-name' },
      fetchProjectList,
    });

    expect(name).toBeUndefined();
    expect(fetchProjectList).not.toHaveBeenCalled();
  });

  it('never blocks a deploy when the lookup fails', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    const name = await warnOnProjectNameMismatch({
      ...base,
      fetchProjectList: async () => {
        throw new Error('network down');
      },
    });

    expect(name).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('gives up on a stalled lookup, so the deploy keeps its configured name', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});
    let received: AbortSignal | undefined;

    const started = Date.now();
    const name = await warnOnProjectNameMismatch({
      ...base,
      timeoutMs: 50,
      // Never answers, and ignores the signal: the deadline still ends the wait.
      fetchProjectList: (_token, _org, signal) => {
        received = signal;
        return new Promise(() => {});
      },
    });

    expect(name).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(received?.aborted).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  describe('against a platform that stalls mid-body', () => {
    let server: Server;

    afterEach(async () => {
      delete process.env.MASTRA_PLATFORM_API_URL;
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });

    it('stops waiting for the response body at the deadline', async () => {
      // Headers and half the JSON, then nothing.
      server = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"projects":[{"id":"proj-1",');
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      process.env.MASTRA_PLATFORM_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      const started = Date.now();
      const name = await warnOnProjectNameMismatch({ ...base, timeoutMs: 100 });

      expect(name).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  });
});
