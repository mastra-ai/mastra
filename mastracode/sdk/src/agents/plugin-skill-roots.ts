import path from 'node:path';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import type { RequestContext } from '@mastra/core/request-context';
import type { Skill } from '@mastra/core/workspace';
import type { LoadedPlugin } from '../plugins/types.js';
import type { MastraCodeState } from '../schema.js';

/** A skills folder an active plugin contributes, with the plugin it belongs to. */
export interface PluginSkillRoot {
  pluginId: string;
  path: string;
}

export function pluginSkillRootsOf(plugins: LoadedPlugin[]): PluginSkillRoot[] {
  return plugins.flatMap(plugin =>
    plugin.status === 'active' ? (plugin.skillPaths ?? []).map(root => ({ pluginId: plugin.id, path: root })) : [],
  );
}

interface NamedRoot extends PluginSkillRoot {
  /** Stable and unique per root: the encoded plugin id, plus `#<n>` when the plugin has several roots. */
  name: string;
  /** 1-based position among the plugin's roots, when it has several. */
  position?: number;
}

/**
 * A plugin's skills folder usually sits inside its install folder, whose path can change on every
 * release. These names stay the same as long as the plugin keeps its id and the order of its roots.
 */
function nameRoots(roots: PluginSkillRoot[]): NamedRoot[] {
  const counts = new Map<string, number>();
  for (const root of roots) counts.set(root.pluginId, (counts.get(root.pluginId) ?? 0) + 1);
  const seen = new Map<string, number>();
  return roots.map(root => {
    const id = encodeURIComponent(root.pluginId);
    if (counts.get(root.pluginId) === 1) return { ...root, name: id };
    const position = (seen.get(root.pluginId) ?? 0) + 1;
    seen.set(root.pluginId, position);
    return { ...root, name: `${id}#${position}`, position };
  });
}

/**
 * The location a plugin skill is shown under in the skills catalog: `plugin:<plugin>/<dir>/SKILL.md`.
 * Returns undefined for a skill outside every plugin root, which keeps the default absolute location.
 * The `skill` and `skill_read` tools resolve the location to this skill's own folder.
 */
export function formatPluginSkillLocation(skill: Pick<Skill, 'path'>, roots: PluginSkillRoot[]): string | undefined {
  const skillPath = path.resolve(skill.path);
  let best: { root: NamedRoot; resolved: string } | undefined;
  for (const root of nameRoots(roots)) {
    const resolved = path.resolve(root.path);
    const relative = path.relative(resolved, skillPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    if (!best || resolved.length > best.resolved.length) best = { root, resolved };
  }
  if (!best) return undefined;
  const relative = path.relative(best.resolved, skillPath).split(path.sep).join('/');
  return `plugin:${best.root.name}/${relative}/SKILL.md`;
}

/** The skills catalog location formatter for the Mastra Code agent; reads the active plugins' roots from session state. */
export function formatMastraCodeSkillLocation(
  skill: Skill,
  { requestContext }: { requestContext: RequestContext },
): string | undefined {
  const controller = requestContext.get('controller') as AgentControllerRequestContext<MastraCodeState> | undefined;
  return formatPluginSkillLocation(skill, controller?.getState()?.pluginSkillRoots ?? []);
}

/** Labels for plugin skill roots in the filesystem instructions: the access stays, the release-specific path is not shown. */
export function pluginSkillRootLabels(roots: PluginSkillRoot[]): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const root of nameRoots(roots)) {
    const which = root.position === undefined ? '' : ` (folder ${root.position})`;
    labels[root.path] = `the skills folder of plugin ${JSON.stringify(root.pluginId)}${which}`;
  }
  return labels;
}
