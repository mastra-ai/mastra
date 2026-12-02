import * as p from '@clack/prompts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectNameMismatchWarning, warnOnProjectNameMismatch } from './name-mismatch.js';

const projects = [{ id: 'proj-1', name: 'platform-name', slug: 'platform-name', organizationId: 'org-1' }];

describe('projectNameMismatchWarning', () => {
  it('points to a rename command that targets this project', () => {
    const warning = projectNameMismatchWarning('local-name', 'platform-name', { projectId: 'proj-1' });
    expect(warning).toContain('"local-name"');
    expect(warning).toContain('"platform-name"');
    expect(warning).toContain('mastra project rename local-name --project proj-1');
    expect(warning).not.toContain('--config');
  });

  it('names the config file the deploy read, so the rename updates it', () => {
    const warning = projectNameMismatchWarning('local-name', 'platform-name', {
      projectId: 'proj-1',
      configFile: '.mastra-project-staging.json',
    });
    expect(warning).toContain('--project proj-1 --config .mastra-project-staging.json');
  });

  it('quotes a config path the shell would split', () => {
    const warning = projectNameMismatchWarning('local-name', 'platform-name', {
      projectId: 'proj-1',
      configFile: "configs/staging project's.json",
    });
    expect(warning).toContain(`--config 'configs/staging project'\\''s.json'`);
  });

  it('quotes a committed name with shell metacharacters as data', () => {
    const hostile = "x\"; $(touch pwned) `id` 'q'";
    const warning = projectNameMismatchWarning(hostile, 'platform-name', { projectId: 'proj-1' });
    expect(warning).toContain("mastra project rename 'x\"; $(touch pwned) `id` '\\''q'\\''' --project proj-1");
  });

  it('strips control characters and suggests no command for such a name', () => {
    const warning = projectNameMismatchWarning('evil\u001b[2Jname', 'platform\u0007-name', { projectId: 'proj-1' });
    expect(warning).toContain('names the project "evil[2Jname", but on the platform it\'s "platform-name"');
    // oxlint-disable-next-line no-control-regex
    expect(warning).not.toMatch(/[\u0000-\u001f]/);
    expect(warning).not.toContain('mastra project rename');
  });

  it('is null when the names match or there is no local name', () => {
    expect(projectNameMismatchWarning('same', 'same', { projectId: 'proj-1' })).toBeNull();
    expect(projectNameMismatchWarning(undefined, 'same', { projectId: 'proj-1' })).toBeNull();
  });
});

describe('warnOnProjectNameMismatch', () => {
  afterEach(() => vi.restoreAllMocks());

  it("warns for the linked project and returns the platform's name", async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    const name = await warnOnProjectNameMismatch({
      token: 't',
      orgId: 'org-1',
      projectId: 'proj-1',
      projectConfig: { projectId: 'proj-1', projectName: 'local-name' },
      fetchProjectList: async () => projects,
    });

    expect(name).toBe('platform-name');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('mastra project rename local-name --project proj-1'));
  });

  it('says nothing when the names match', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    await warnOnProjectNameMismatch({
      token: 't',
      orgId: 'org-1',
      projectId: 'proj-1',
      projectConfig: { projectId: 'proj-1', projectName: 'platform-name' },
      fetchProjectList: async () => projects,
    });

    expect(warn).not.toHaveBeenCalled();
  });

  it("doesn't look anything up for a project the config doesn't link", async () => {
    const fetchProjectList = vi.fn(async () => projects);

    const name = await warnOnProjectNameMismatch({
      token: 't',
      orgId: 'org-1',
      projectId: 'proj-1',
      projectConfig: { projectId: 'proj-other', projectName: 'local-name' },
      fetchProjectList,
    });

    expect(name).toBeUndefined();
    expect(fetchProjectList).not.toHaveBeenCalled();
  });

  it('never blocks a deploy when the lookup fails', async () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    const name = await warnOnProjectNameMismatch({
      token: 't',
      orgId: 'org-1',
      projectId: 'proj-1',
      projectConfig: { projectId: 'proj-1', projectName: 'local-name' },
      fetchProjectList: async () => {
        throw new Error('network down');
      },
    });

    expect(name).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });
});
