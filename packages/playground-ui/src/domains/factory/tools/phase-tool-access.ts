/** What the access helpers read of a phase: grants only matter on working phases, the ones sessions work. */
interface AccessPhase {
  key: string;
  name: string;
  kind: string;
  tools?: readonly string[] | null;
}

/** New tool lists by phase key; null grants nothing. Only phases whose list changes are listed. */
export type PhaseToolChanges = ReadonlyMap<string, string[] | null>;

function working<Phase extends AccessPhase>(phases: readonly Phase[]): Phase[] {
  return phases.filter(phase => phase.kind === 'working');
}

function granters<Phase extends AccessPhase>(phases: readonly Phase[], toolId: string): Phase[] {
  return working(phases).filter(phase => phase.tools?.includes(toolId));
}

/** The keys of the working phases that may call a tool: the phases granting it, or every one when none does. */
function accessOf(phases: readonly AccessPhase[], toolId: string): Set<string> {
  const granting = granters(phases, toolId);
  return new Set((granting.length > 0 ? granting : working(phases)).map(phase => phase.key));
}

/**
 * The catalog tools a phase may call, plus any tool it grants that the catalog doesn't list, so that grant can be
 * taken back.
 */
export function usableTools(phases: readonly AccessPhase[], phaseKey: string, catalogIds: readonly string[]): string[] {
  const own = phases.find(phase => phase.key === phaseKey)?.tools ?? [];
  const usable = catalogIds.filter(id => accessOf(phases, id).has(phaseKey));
  return [...usable, ...own.filter(id => !catalogIds.includes(id))];
}

/** Tools only this phase may call: turning one off would leave no phase with it, which grants can't say. */
export function soleTools(phases: readonly AccessPhase[], phaseKey: string, catalogIds: readonly string[]): string[] {
  if (working(phases).length < 2) return [...catalogIds];
  return catalogIds.filter(id => {
    const access = accessOf(phases, id);
    return access.size === 1 && access.has(phaseKey);
  });
}

/** Which phases may call a tool, as the editor shows it under the tool. */
export function accessSummary(phases: readonly AccessPhase[], toolId: string): string {
  const granting = granters(phases, toolId);
  return granting.length > 0 ? `Only in ${granting.map(phase => phase.name).join(', ')}` : 'Every phase';
}

/**
 * The grants that give a phase exactly the `usable` tools, changing only the tools whose access changes. A tool
 * every working phase may call is granted nowhere; any other is granted by exactly the phases that may call it. A
 * tool the catalog doesn't list is only ever taken back from this phase.
 */
export function withToolAccess(
  phases: readonly AccessPhase[],
  phaseKey: string,
  usable: readonly string[],
  catalogIds: readonly string[],
): PhaseToolChanges {
  const before = new Set(usableTools(phases, phaseKey, catalogIds));
  const after = new Set(usable);
  const tools = new Map(phases.map(phase => [phase.key, [...(phase.tools ?? [])]]));
  const everyWorking = working(phases).map(phase => phase.key);
  const toggled = [...new Set([...before, ...after])].filter(id => before.has(id) !== after.has(id));

  for (const id of toggled) {
    if (!catalogIds.includes(id)) {
      tools.set(
        phaseKey,
        (tools.get(phaseKey) ?? []).filter(tool => tool !== id),
      );
      continue;
    }
    const access = accessOf(phases, id);
    if (after.has(id)) access.add(phaseKey);
    else access.delete(phaseKey);
    if (access.size === 0) continue;
    const everywhere = everyWorking.every(key => access.has(key));
    for (const key of everyWorking) {
      const list = tools.get(key) ?? [];
      const grants = !everywhere && access.has(key);
      if (grants && !list.includes(id)) tools.set(key, [...list, id]);
      if (!grants && list.includes(id))
        tools.set(
          key,
          list.filter(tool => tool !== id),
        );
    }
  }

  const changes = new Map<string, string[] | null>();
  for (const phase of phases) {
    const next = tools.get(phase.key) ?? [];
    const was = phase.tools ?? [];
    if (next.length !== was.length || next.some((id, at) => id !== was[at])) {
      changes.set(phase.key, next.length > 0 ? next : null);
    }
  }
  return changes;
}
