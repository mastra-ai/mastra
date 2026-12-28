/** A request between agents, as one thread saw it. */
export interface FleetRequest {
  id: string;
  at: number;
  /** When it was answered or passed on; unset while no reply has come. */
  answeredAt?: number;
}

/** One of the person's threads with a managed agent, and the requests running through it. */
export interface FleetThread {
  /** `agentId/threadId`. */
  key: string;
  agentId: string;
  agentName: string;
  threadId: string;
  /** The thread's title, or its first message's first line. */
  title: string;
  /** Who started the thread. */
  origin: 'you' | 'schedule' | 'agent';
  /** The newest message's first line and who wrote it. */
  latest?: { by: 'you' | 'agent' | 'signal'; text: string };
  lastActivity?: number;
  /** Requests this thread sent that expect a reply. */
  asked: FleetRequest[];
  /** Requests other agents' threads sent this one, and where they came from. */
  askedBy: (FleetRequest & { fromAgentId?: string; fromThreadId?: string })[];
  /** A run of the thread waits on the person: a tool to approve, or a tool that suspended. */
  waitingOnYou?: { at: number; text: string };
}

/** A thread that can't go on until someone answers, or one another agent is waiting on. */
export interface BlockedRow {
  key: string;
  /** `you`: waits on the person. `agent`: waits on another agent's reply. `owes`: another agent waits on it. */
  kind: 'you' | 'agent' | 'owes';
  thread: FleetThread;
  /** Since when. */
  at: number;
  /** `waiting on you`, `waiting on Publisher`, `owes Planner a reply`. */
  label: string;
  detail: string;
}

/** One line of the conversation tree: a thread, or a request that went out of the threads read. */
export interface ConversationRow {
  key: string;
  depth: number;
  /** The thread the row shows, or for a request whose answerer isn't read, the thread that asked. */
  thread: FleetThread;
  /** Set on a thread row; unset on a request whose answerer isn't read. */
  shown: boolean;
  /** `you → Support`, `asked Publisher (request req-7, no reply yet)`. */
  text: string;
  /** False for threads that talk to no other agent; they follow the connected ones. */
  connected: boolean;
}

export interface FleetGraph {
  blocked: BlockedRow[];
  /** What holds each thread up, by thread key, the person's turn first: unset when nothing does. */
  holds: Map<string, { kind: BlockedRow['kind']; label: string }>;
  rows: ConversationRow[];
  /** Conversations in which agents talk to each other. */
  connected: number;
}

const requestNote = (request: FleetRequest) =>
  `request ${request.id}, ${request.answeredAt === undefined ? 'no reply yet' : 'answered'}`;

/**
 * Joins the threads read into who waits on whom and which threads talk to which. Both sides of a
 * request carry its id, so a reply sent before the asker reads it still counts as answered; the
 * asker's `fromThreadId` links threads when only the answerer's side is read.
 */
export function fleetGraph(threads: readonly FleetThread[], agentName: (agentId: string) => string): FleetGraph {
  const byThread = new Map(threads.map(thread => [thread.threadId, thread]));
  const askers = new Map<string, FleetThread>();
  const answerers = new Map<string, { thread: FleetThread; request: FleetThread['askedBy'][number] }>();
  for (const thread of threads) {
    for (const request of thread.asked) askers.set(request.id, thread);
    for (const request of thread.askedBy) answerers.set(request.id, { thread, request });
  }
  const answered = (id: string) =>
    [...(askers.get(id)?.asked ?? []), ...(answerers.get(id) ? [answerers.get(id)!.request] : [])].some(
      request => request.id === id && request.answeredAt !== undefined,
    );
  const asker = (request: FleetThread['askedBy'][number]): FleetThread | undefined => {
    const byId = askers.get(request.id);
    if (byId) return byId;
    const byFrom = request.fromThreadId ? byThread.get(request.fromThreadId) : undefined;
    return byFrom && (!request.fromAgentId || byFrom.agentId === request.fromAgentId) ? byFrom : undefined;
  };

  const blocked: BlockedRow[] = [];
  for (const thread of threads) {
    if (thread.waitingOnYou)
      blocked.push({
        key: `you:${thread.key}`,
        kind: 'you',
        thread,
        at: thread.waitingOnYou.at,
        label: 'waiting on you',
        detail: thread.waitingOnYou.text,
      });
    for (const request of thread.asked) {
      if (answered(request.id)) continue;
      const answerer = answerers.get(request.id)?.thread;
      blocked.push({
        key: `agent:${thread.key}:${request.id}`,
        kind: 'agent',
        thread,
        at: request.at,
        label: `waiting on ${answerer ? answerer.agentName : 'a reply'}`,
        detail: `request ${request.id}`,
      });
    }
    for (const request of thread.askedBy) {
      // The asker's own row says it waits; the answerer's says so only when the asker isn't read.
      if (answered(request.id) || askers.has(request.id)) continue;
      blocked.push({
        key: `owes:${thread.key}:${request.id}`,
        kind: 'owes',
        thread,
        at: request.at,
        label: `owes ${request.fromAgentId ? agentName(request.fromAgentId) : 'an agent'} a reply`,
        detail: `request ${request.id}`,
      });
    }
  }
  const rank = { you: 0, agent: 1, owes: 2 };
  // The person's turn first, then whatever has waited longest.
  blocked.sort((a, b) => rank[a.kind] - rank[b.kind] || a.at - b.at);
  const holds: FleetGraph['holds'] = new Map();
  for (const row of blocked) if (!holds.has(row.thread.key)) holds.set(row.thread.key, row);
  // A debt the asker's own row already shows in Blocked still marks the thread that owes it.
  for (const thread of threads) {
    if (holds.has(thread.key)) continue;
    const owed = thread.askedBy.find(request => !answered(request.id));
    if (owed) {
      const by = asker(owed)?.agentName ?? (owed.fromAgentId ? agentName(owed.fromAgentId) : 'an agent');
      holds.set(thread.key, { kind: 'owes', label: `owes ${by} a reply` });
    }
  }

  // Each thread hangs under the thread that asked it something, when that thread is read.
  const children = new Map<string, { thread: FleetThread; request: FleetRequest }[]>();
  const parented = new Set<string>();
  for (const thread of threads)
    for (const request of thread.askedBy) {
      const parent = asker(request);
      if (!parent || parent === thread || parented.has(thread.key)) continue;
      parented.add(thread.key);
      children.set(parent.key, [...(children.get(parent.key) ?? []), { thread, request }]);
    }

  const latest = (thread: FleetThread) => thread.lastActivity ?? 0;
  const groups: { rows: ConversationRow[]; connected: boolean; at: number }[] = [];
  const placed = new Set<string>();
  const roots = threads.filter(thread => !parented.has(thread.key));
  // A cycle of threads asking each other has no root; its oldest-active thread stands in for one.
  const rest = () => threads.filter(thread => !placed.has(thread.key)).sort((a, b) => latest(a) - latest(b));
  for (const root of [...roots, ...rest()]) {
    if (placed.has(root.key)) continue;
    const rows: ConversationRow[] = [];
    let at = 0;
    const visit = (thread: FleetThread, depth: number, text: string) => {
      if (placed.has(thread.key)) return;
      placed.add(thread.key);
      at = Math.max(at, latest(thread));
      rows.push({ key: thread.key, depth, thread, shown: true, text, connected: false });
      const answered = new Set<string>();
      for (const child of children.get(thread.key) ?? []) {
        answered.add(child.request.id);
        visit(child.thread, depth + 1, `asked ${child.thread.agentName} (${requestNote(child.request)})`);
      }
      for (const request of thread.asked)
        if (!answered.has(request.id) && !answerers.has(request.id))
          rows.push({
            key: `${thread.key}:asked:${request.id}`,
            depth: depth + 1,
            thread,
            shown: false,
            text: `asked another agent (${requestNote(request)})`,
            connected: false,
          });
    };
    const outside = root.askedBy.find(request => !asker(request));
    const origin = outside
      ? outside.fromAgentId
        ? agentName(outside.fromAgentId)
        : 'an agent'
      : { you: 'you', schedule: 'schedule', agent: 'an agent' }[root.origin];
    visit(root, 0, `${origin} → ${root.agentName}`);
    const connected = rows.length > 1 || root.askedBy.length > 0;
    for (const row of rows) row.connected = connected;
    groups.push({ rows, connected, at });
  }
  groups.sort((a, b) => Number(b.connected) - Number(a.connected) || b.at - a.at);
  return {
    blocked,
    holds,
    rows: groups.flatMap(group => group.rows),
    connected: groups.filter(group => group.connected).length,
  };
}
