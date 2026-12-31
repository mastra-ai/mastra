/** What the access helpers read of a phase: grants only matter on working phases, the ones sessions work. */
interface AccessPhase {
  key: string;
  name: string;
  kind: string;
  tools?: readonly string[] | null;
  exitTool?: { id: string } | null;
  runner?: { context?: string } | null;
  outcomes?: readonly { to: string }[] | null;
}

/**
 * Factory takes the review phase granting this tool for the board's self-review, so the editor never drops the grant
 * by granting it nowhere: a tool every working phase may call is granted by each of them instead.
 */
const CREATE_CHANGE_REQUEST_TOOL = 'source_control_create_change_request';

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

/** Whether the tool is the phase's exit tool, which Factory lets the phase call whatever the grants say. */
function exitsWith(phases: readonly AccessPhase[], phaseKey: string, toolId: string): boolean {
  const phase = phases.find(candidate => candidate.key === phaseKey);
  return phase?.kind === 'working' && phase.exitTool?.id === toolId;
}

/**
 * The catalog tools a phase may call, plus any tool it grants that the catalog doesn't list, so that grant can be
 * taken back.
 */
export function usableTools(phases: readonly AccessPhase[], phaseKey: string, catalogIds: readonly string[]): string[] {
  const own = phases.find(phase => phase.key === phaseKey)?.tools ?? [];
  const usable = catalogIds.filter(id => accessOf(phases, id).has(phaseKey) || exitsWith(phases, phaseKey, id));
  return [...usable, ...own.filter(id => !catalogIds.includes(id))];
}

/**
 * Tools whose switch can't change on this phase: its exit tool, which it always calls, and a tool only it may call,
 * since turning that off would leave no phase with it, which grants can't say.
 */
export function lockedTools(
  phases: readonly AccessPhase[],
  phaseKey: string,
  catalogIds: readonly string[],
  unchecked: readonly string[] = [],
): string[] {
  const listed = catalogIds.filter(id => {
    if (exitsWith(phases, phaseKey, id) || switchMovesReviews(phases, phaseKey, id)) return true;
    const access = accessOf(phases, id);
    return access.size === 1 && access.has(phaseKey);
  });
  // A tool the catalog couldn't check may still reach sessions; taking back its only grant would open it to every phase.
  return [...listed, ...unchecked.filter(id => exitsWith(phases, phaseKey, id) || soleGranter(phases, phaseKey, id))];
}

/**
 * The phases Factory takes for the board's self-review and pull-request review, as `boardParts` and the server's
 * `selfReviewPhase` pick them: the review phase granting the create tool, preferring the one ending with
 * `factory_self_review`, then one ending with the create tool; and the first other review phase that keeps a card.
 */
function reviewParts(phases: readonly AccessPhase[]): { self?: AccessPhase; pullRequest?: AccessPhase } {
  const reviews = working(phases).filter(phase => phase.runner?.context === 'review');
  const granting = reviews.filter(phase => phase.tools?.includes(CREATE_CHANGE_REQUEST_TOOL));
  const endsWith = (tool: string) => granting.find(phase => phase.exitTool?.id === tool);
  const self = endsWith('factory_self_review') ?? endsWith(CREATE_CHANGE_REQUEST_TOOL) ?? granting[0];
  const pullRequest = reviews.find(
    phase => phase !== self && phase.outcomes?.some(outcome => outcome.to === phase.key),
  );
  return { self, pullRequest };
}

/**
 * Whether switching the create tool on or off here would quietly move the board's self-review or pull-request review
 * to another phase. A board with no self-review gets one by switching the tool on in a review phase; otherwise a
 * phase takes the self-review only by ending with `factory_self_review` or the create tool.
 */
function wouldMoveReviews(phases: readonly AccessPhase[], phaseKey: string, toolId: string, on: boolean): boolean {
  if (toolId !== CREATE_CHANGE_REQUEST_TOOL) return false;
  const grants = grantsAfter(phases, phaseKey, toolId, on);
  const next = phases.map(phase => (grants.has(phase.key) ? { ...phase, tools: grants.get(phase.key) } : phase));
  const before = reviewParts(phases);
  const after = reviewParts(next);
  const selfKey = after.self?.key;
  const self = phases.find(phase => phase.key === selfKey);
  const chosen =
    after.self?.key === before.self?.key ||
    (on && before.self === undefined && after.self?.key === phaseKey) ||
    self?.exitTool?.id === 'factory_self_review' ||
    self?.exitTool?.id === CREATE_CHANGE_REQUEST_TOOL;
  return !chosen || after.pullRequest?.key !== before.pullRequest?.key;
}

/** Whether this phase's switch for the tool would move a review part, whichever way it turns. */
function switchMovesReviews(phases: readonly AccessPhase[], phaseKey: string, toolId: string): boolean {
  return wouldMoveReviews(phases, phaseKey, toolId, !accessOf(phases, toolId).has(phaseKey));
}

function soleGranter(phases: readonly AccessPhase[], phaseKey: string, toolId: string): boolean {
  const granting = granters(phases, toolId);
  return granting.length === 1 && granting[0]?.key === phaseKey;
}

/** Why a tool's switch is locked on this phase, or undefined when it isn't. */
export function lockedReason(
  phases: readonly AccessPhase[],
  phaseKey: string,
  toolId: string,
  unchecked: readonly string[] = [],
): string | undefined {
  if (exitsWith(phases, phaseKey, toolId)) return "This phase's exit tool, so it can always call it.";
  if (switchMovesReviews(phases, phaseKey, toolId))
    return 'Changing it here would move which phase is the self-review or the pull request review. Switch it on in the phase that should self-review, or end that phase with factory_self_review or this tool.';
  if (unchecked.includes(toolId))
    return soleGranter(phases, phaseKey, toolId)
      ? "Only this phase grants it. It stays on until the tools load, so it doesn't open to every phase."
      : undefined;
  const access = accessOf(phases, toolId);
  return access.size === 1 && access.has(phaseKey) ? 'Only this phase may call it, so it stays on.' : undefined;
}

/** Whether the board has more than one working phase, the only case where a phase's tools can differ. */
export function toolsCanDiffer(phases: readonly AccessPhase[]): boolean {
  return working(phases).length > 1;
}

/** Which phases may call a tool, as the editor shows it under the tool: its granters, and the phases ending with it. */
export function accessSummary(phases: readonly AccessPhase[], toolId: string): string {
  const granting = granters(phases, toolId);
  if (granting.length === 0) return 'Every phase';
  const calling = working(phases).filter(phase => granting.includes(phase) || exitsWith(phases, phase.key, toolId));
  return `Only in ${calling.map(phase => phase.name).join(', ')}`;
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
  const toggled = [...new Set([...before, ...after])].filter(id => before.has(id) !== after.has(id));

  for (const id of toggled) {
    if (exitsWith(phases, phaseKey, id) || wouldMoveReviews(phases, phaseKey, id, after.has(id))) continue;
    if (!catalogIds.includes(id)) {
      tools.set(
        phaseKey,
        (tools.get(phaseKey) ?? []).filter(tool => tool !== id),
      );
      continue;
    }
    for (const [key, list] of grantsAfter(phases, phaseKey, id, after.has(id), tools)) tools.set(key, list);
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

/**
 * The tool lists that change when this phase gains or loses access to a tool: a tool every working phase may call
 * is granted nowhere, apart from the create tool; any other is granted by exactly the phases that may call it.
 */
function grantsAfter(
  phases: readonly AccessPhase[],
  phaseKey: string,
  id: string,
  on: boolean,
  tools: ReadonlyMap<string, readonly string[]> = new Map(phases.map(phase => [phase.key, phase.tools ?? []])),
): Map<string, string[]> {
  const changed = new Map<string, string[]>();
  const access = accessOf(phases, id);
  if (on) access.add(phaseKey);
  else access.delete(phaseKey);
  if (access.size === 0) return changed;
  const everyWorking = working(phases).map(phase => phase.key);
  const everywhere = id !== CREATE_CHANGE_REQUEST_TOOL && everyWorking.every(key => access.has(key));
  for (const key of everyWorking) {
    const list = tools.get(key) ?? [];
    const grants = !everywhere && access.has(key);
    if (grants && !list.includes(id)) changed.set(key, [...list, id]);
    if (!grants && list.includes(id))
      changed.set(
        key,
        list.filter(tool => tool !== id),
      );
  }
  return changed;
}
