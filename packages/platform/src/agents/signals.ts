/**
 * Requests and replies between agents, read from a thread's messages — the Platform's signal
 * surface. A signal sent with `expectsReply` carries a `requestId`. The recipient owes that
 * request an answer until its thread shows one: an `agent_signal_send` call that answered it
 * (`inReplyTo`) or passed it on (`handedOff`), or the marker its run end writes after sending its
 * final answer back. A request passed on keeps its id and names the agent waiting on it, so
 * whoever holds it last answers the agent that asked first. These shapes mirror what the Managed
 * Agents runtime writes; parse the thread's messages oldest first.
 */

/** The signal tool's names: `send_agent_signal` is its name before a rename; old threads still show it. */
const SIGNAL_TOOL_NAMES: ReadonlySet<string> = new Set(['agent_signal_send', 'send_agent_signal']);

/** Data part a run's end writes on its answer after replying to a request for it. */
const SIGNAL_REPLY_PART = 'data-signal-reply';

/**
 * A request this thread's agent owes an answer to, and where the answer goes: `resourceId` names
 * the asker's resource when it is a deployed agent, whose thread lives on its deploy.
 */
export interface PlatformSignalRequest {
  id: string;
  agentId: string;
  threadId: string;
  resourceId?: string;
}

export interface PlatformSignalRequests {
  /** Requests the thread leaves open, oldest first. */
  open: PlatformSignalRequest[];
  /** The open requests due an answer now: those not waiting on an answer to a request this agent sent after them. */
  due: PlatformSignalRequest[];
}

/** One signal event in a thread, oldest first: a signal received, a signal sent, or a run-end reply marker. */
export type PlatformSignalEvent =
  | {
      kind: 'received';
      /** The sender. Absent on malformed or pre-rename messages. */
      fromAgentId?: string;
      fromThreadId?: string;
      /** Set when the signal opened a request this agent owes an answer to. */
      requestId?: string;
      /** Set when the signal answered a request this agent sent. */
      inReplyTo?: string;
      /** On a handed-off request, the agent that asked first — where the answer goes. */
      replyTo?: { agentId: string; threadId: string; resourceId?: string };
    }
  | {
      kind: 'sent';
      /** Set when the sent signal expects a reply. */
      requestId?: string;
      /** The request this signal answered. */
      inReplyTo?: string;
      /** The request this signal passed on. */
      handedOff?: string;
    }
  | {
      kind: 'replied';
      /** The request the run's final answer closed. */
      inReplyTo: string;
    };

type Part = {
  type?: string;
  data?: unknown;
  toolInvocation?: { state?: string; toolName?: string; result?: unknown };
};
type Message = {
  role?: string;
  content?: { parts?: Part[]; metadata?: { signal?: { attributes?: Record<string, unknown> } } };
};

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/**
 * The requests `messages` leave open, oldest first, and the ones due an answer now. Pass the
 * thread's messages oldest first, as the Platform's thread reads return them.
 */
export function signalRequestsIn(messages: readonly unknown[]): PlatformSignalRequests {
  const open = new Map<string, PlatformSignalRequest & { at: number }>();
  // Requests this agent sent and has no answer to yet, with when it sent them.
  const asked = new Map<string, number>();
  messages.forEach((raw, at) => {
    const message = raw as Message;
    if (message.role === 'signal') {
      const attributes = message.content?.metadata?.signal?.attributes ?? {};
      const answered = text(attributes.inReplyTo);
      if (answered) asked.delete(answered);
      const id = text(attributes.requestId);
      const passedOn = text(attributes.replyToAgentId);
      const agentId = passedOn ?? text(attributes.fromAgentId);
      const threadId = text(attributes.replyToThreadId) ?? text(attributes.fromThreadId);
      const resourceId = passedOn ? text(attributes.replyToResourceId) : text(attributes.fromResourceId);
      if (id && agentId && threadId) {
        open.set(id, { id, agentId, threadId, ...(resourceId && { resourceId }), at });
      }
      return;
    }
    for (const part of message.content?.parts ?? []) {
      if (part.type === SIGNAL_REPLY_PART) {
        const replied = text((part.data as { inReplyTo?: unknown } | undefined)?.inReplyTo);
        if (replied) open.delete(replied);
        continue;
      }
      const call = part.toolInvocation;
      if (part.type !== 'tool-invocation' || call?.state !== 'result' || !SIGNAL_TOOL_NAMES.has(call.toolName ?? '')) {
        continue;
      }
      const result = (call.result ?? {}) as Record<string, unknown>;
      const closed = text(result.inReplyTo) ?? text(result.handedOff);
      if (closed) open.delete(closed);
      const requestId = text(result.requestId);
      if (requestId) asked.set(requestId, at);
    }
  });
  const requests = [...open.values()];
  const lastAsked = Math.max(-1, ...asked.values());
  const strip = ({ at: _at, ...request }: PlatformSignalRequest & { at: number }): PlatformSignalRequest => request;
  return {
    open: requests.map(strip),
    due: requests.filter(request => request.at > lastAsked).map(strip),
  };
}

/** The signal events `messages` carry, oldest first. Pass the thread's messages oldest first. */
export function signalActivityIn(messages: readonly unknown[]): PlatformSignalEvent[] {
  const events: PlatformSignalEvent[] = [];
  for (const raw of messages) {
    const message = raw as Message;
    if (message.role === 'signal') {
      const attributes = message.content?.metadata?.signal?.attributes ?? {};
      const replyToAgentId = text(attributes.replyToAgentId);
      const replyToThreadId = text(attributes.replyToThreadId);
      const replyToResourceId = text(attributes.replyToResourceId);
      events.push({
        kind: 'received',
        ...(text(attributes.fromAgentId) && { fromAgentId: text(attributes.fromAgentId) }),
        ...(text(attributes.fromThreadId) && { fromThreadId: text(attributes.fromThreadId) }),
        ...(text(attributes.requestId) && { requestId: text(attributes.requestId) }),
        ...(text(attributes.inReplyTo) && { inReplyTo: text(attributes.inReplyTo) }),
        ...(replyToAgentId &&
          replyToThreadId && {
            replyTo: {
              agentId: replyToAgentId,
              threadId: replyToThreadId,
              ...(replyToResourceId && { resourceId: replyToResourceId }),
            },
          }),
      });
      continue;
    }
    for (const part of message.content?.parts ?? []) {
      if (part.type === SIGNAL_REPLY_PART) {
        const replied = text((part.data as { inReplyTo?: unknown } | undefined)?.inReplyTo);
        if (replied) events.push({ kind: 'replied', inReplyTo: replied });
        continue;
      }
      const call = part.toolInvocation;
      if (part.type !== 'tool-invocation' || call?.state !== 'result' || !SIGNAL_TOOL_NAMES.has(call.toolName ?? '')) {
        continue;
      }
      const result = (call.result ?? {}) as Record<string, unknown>;
      events.push({
        kind: 'sent',
        ...(text(result.requestId) && { requestId: text(result.requestId) }),
        ...(text(result.inReplyTo) && { inReplyTo: text(result.inReplyTo) }),
        ...(text(result.handedOff) && { handedOff: text(result.handedOff) }),
      });
    }
  }
  return events;
}
