import { describe, expect, it } from 'vitest';
import type { LoadedPlugin } from '../../plugins/types.js';
import { formatPluginSkillLocation, pluginSkillRootLabels, pluginSkillRootsOf } from '../plugin-skill-roots.js';

const release = (sha: string) => `/opt/releases/director/${sha}/skills`;

describe('formatPluginSkillLocation', () => {
  it('gives the same location for the same skill in two releases', () => {
    const a = formatPluginSkillLocation({ path: `${release('aaaa')}/member-plan` }, [
      { pluginId: 'director', path: release('aaaa') },
    ]);
    const b = formatPluginSkillLocation({ path: `${release('bbbb')}/member-plan` }, [
      { pluginId: 'director', path: release('bbbb') },
    ]);
    expect(a).toBe('plugin:director/member-plan/SKILL.md');
    expect(b).toBe(a);
  });

  it('keeps nested skill folders apart', () => {
    const roots = [{ pluginId: 'director', path: release('aaaa') }];
    const top = formatPluginSkillLocation({ path: `${release('aaaa')}/review` }, roots);
    const nested = formatPluginSkillLocation({ path: `${release('aaaa')}/team/review` }, roots);
    expect(top).toBe('plugin:director/review/SKILL.md');
    expect(nested).toBe('plugin:director/team/review/SKILL.md');
  });

  it('keeps same-named skills of different plugins apart', () => {
    const roots = [
      { pluginId: 'director', path: '/opt/director/skills' },
      { pluginId: 'sentinel', path: '/opt/sentinel/skills' },
    ];
    expect(formatPluginSkillLocation({ path: '/opt/director/skills/review' }, roots)).toBe(
      'plugin:director/review/SKILL.md',
    );
    expect(formatPluginSkillLocation({ path: '/opt/sentinel/skills/review' }, roots)).toBe(
      'plugin:sentinel/review/SKILL.md',
    );
  });

  it('keeps a plugin id with a slash apart from a nested folder of another plugin', () => {
    const roots = [
      { pluginId: 'a/b', path: '/opt/one/skills' },
      { pluginId: 'a', path: '/opt/two/skills' },
    ];
    const slashId = formatPluginSkillLocation({ path: '/opt/one/skills/c' }, roots);
    const nested = formatPluginSkillLocation({ path: '/opt/two/skills/b/c' }, roots);
    expect(slashId).toBe('plugin:a%2Fb/c/SKILL.md');
    expect(nested).toBe('plugin:a/b/c/SKILL.md');
    expect(slashId).not.toBe(nested);
  });

  it('numbers the roots of a plugin that has several, so equal folder names stay apart', () => {
    const roots = [
      { pluginId: 'director', path: '/opt/d/skills' },
      { pluginId: 'director', path: '/opt/d/more-skills' },
    ];
    expect(formatPluginSkillLocation({ path: '/opt/d/skills/x' }, roots)).toBe('plugin:director#1/x/SKILL.md');
    expect(formatPluginSkillLocation({ path: '/opt/d/more-skills/x' }, roots)).toBe('plugin:director#2/x/SKILL.md');
  });

  it('uses the innermost root when one root sits inside another', () => {
    const roots = [
      { pluginId: 'outer', path: '/opt/p/skills' },
      { pluginId: 'inner', path: '/opt/p/skills/sub' },
    ];
    expect(formatPluginSkillLocation({ path: '/opt/p/skills/sub/x' }, roots)).toBe('plugin:inner/x/SKILL.md');
    expect(formatPluginSkillLocation({ path: '/opt/p/skills/y' }, roots)).toBe('plugin:outer/y/SKILL.md');
  });

  it('gives no location for skills outside every plugin root, or for a root itself', () => {
    const roots = [{ pluginId: 'director', path: release('aaaa') }];
    expect(formatPluginSkillLocation({ path: '/home/me/.mastracode/skills/mine' }, roots)).toBeUndefined();
    expect(formatPluginSkillLocation({ path: `${release('aaaa')}-other/x` }, roots)).toBeUndefined();
    expect(formatPluginSkillLocation({ path: release('aaaa') }, roots)).toBeUndefined();
    expect(formatPluginSkillLocation({ path: `${release('aaaa')}/x` }, [])).toBeUndefined();
  });

  it('gives a different location to every distinct skill folder across all the cases above', () => {
    const roots = [
      { pluginId: 'director', path: '/opt/d/skills' },
      { pluginId: 'director', path: '/opt/d/more-skills' },
      { pluginId: 'a/b', path: '/opt/one/skills' },
      { pluginId: 'a', path: '/opt/two/skills' },
      { pluginId: 'inner', path: '/opt/d/skills/sub' },
    ];
    const folders = [
      '/opt/d/skills/x',
      '/opt/d/more-skills/x',
      '/opt/d/skills/sub/x',
      '/opt/d/skills/sub',
      '/opt/one/skills/c',
      '/opt/two/skills/b/c',
      '/opt/two/skills/c',
    ];
    const locations = folders.map(folder => formatPluginSkillLocation({ path: folder }, roots));
    expect(locations.every(Boolean)).toBe(true);
    expect(new Set(locations).size).toBe(folders.length);
  });
});

describe('pluginSkillRootLabels', () => {
  it('names each root by its plugin, without its path', () => {
    const labels = pluginSkillRootLabels([
      { pluginId: 'director', path: release('aaaa') },
      { pluginId: 'sentinel', path: '/opt/sentinel/skills' },
    ]);
    expect(labels).toEqual({
      [release('aaaa')]: 'the skills folder of plugin "director"',
      '/opt/sentinel/skills': 'the skills folder of plugin "sentinel"',
    });
  });

  it('gives the same labels for two releases of the same plugin', () => {
    const a = Object.values(pluginSkillRootLabels([{ pluginId: 'director', path: release('aaaa') }]));
    const b = Object.values(pluginSkillRootLabels([{ pluginId: 'director', path: release('bbbb') }]));
    expect(a).toEqual(b);
  });

  it('numbers the folders of a plugin that has several', () => {
    expect(
      pluginSkillRootLabels([
        { pluginId: 'director', path: '/opt/d/skills' },
        { pluginId: 'director', path: '/opt/d/more-skills' },
      ]),
    ).toEqual({
      '/opt/d/skills': 'the skills folder of plugin "director" (folder 1)',
      '/opt/d/more-skills': 'the skills folder of plugin "director" (folder 2)',
    });
  });
});

describe('pluginSkillRootsOf', () => {
  it('lists the skill folders of active plugins with their plugin ids, in order', () => {
    const plugins = [
      { id: 'director', status: 'active', skillPaths: ['/opt/d/skills', '/opt/d/more'] },
      { id: 'off', status: 'error', skillPaths: ['/opt/off/skills'] },
      { id: 'sentinel', status: 'active' },
    ] as unknown as LoadedPlugin[];
    expect(pluginSkillRootsOf(plugins)).toEqual([
      { pluginId: 'director', path: '/opt/d/skills' },
      { pluginId: 'director', path: '/opt/d/more' },
    ]);
  });
});
