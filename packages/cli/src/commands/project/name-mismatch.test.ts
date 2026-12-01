import * as p from '@clack/prompts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectNameMismatchWarning, warnOnProjectNameMismatch } from './name-mismatch.js';

const projects = [{ id: 'proj-1', name: 'platform-name', slug: 'platform-name', organizationId: 'org-1' }];

describe('projectNameMismatchWarning', () => {
  it('points to the rename command when the names differ', () => {
    const warning = projectNameMismatchWarning('local-name', 'platform-name');
    expect(warning).toContain('"local-name"');
    expect(warning).toContain('"platform-name"');
    expect(warning).toContain('mastra project rename "local-name"');
  });

  it('is null when the names match or there is no local name', () => {
    expect(projectNameMismatchWarning('same', 'same')).toBeNull();
    expect(projectNameMismatchWarning(undefined, 'same')).toBeNull();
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
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('mastra project rename "local-name"'));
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
