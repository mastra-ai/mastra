import type { CardElement } from 'chat';
import type { RequestContext } from '../request-context';
import type { ChannelSuspendPayload } from './types';

/**
 * Request context key for the card button a channel click resumes a paused tool
 * call with. Plain data, so it survives engines that serialize the request context.
 * @internal
 */
export const CHANNEL_TOOL_RESUME_KEY = '__mastra_channel_tool_resume';

/** The tool call a channel click resumes, and the button that was clicked. @internal */
export interface ChannelToolResume {
  toolCallId: string;
  actionId: string;
}

/** The `channelCard` a paused tool put in its suspend payload, if it is a Chat SDK card. */
export function channelCardOf(suspendPayload: unknown): CardElement | undefined {
  const card = (suspendPayload as ChannelSuspendPayload | undefined)?.channelCard;
  return card && typeof card === 'object' && card.type === 'card' && Array.isArray(card.children) ? card : undefined;
}

/** Whether `card` shows the button with this exact action id. */
export function offersToolResume(card: CardElement, actionId: string): boolean {
  const visit = (node: unknown): boolean => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    const { type, id, children } = node as { type?: unknown; id?: unknown; children?: unknown };
    if (type === 'button' && id === actionId) return true;
    return Array.isArray(children) && children.some(visit);
  };
  return visit(card);
}

/**
 * Whether a resumed tool call is answering a channel click for a pause it is no
 * longer at. The pause is read from the suspension the resume claimed, so this
 * holds even when another instance resumed the call, and the tool paused again,
 * after the click was checked.
 * @internal
 */
export function isStaleChannelToolResume(
  requestContext: RequestContext | undefined,
  toolCallId: string,
  suspendPayload: unknown,
): boolean {
  const expected = requestContext?.get(CHANNEL_TOOL_RESUME_KEY) as ChannelToolResume | undefined;
  if (!expected || expected.toolCallId !== toolCallId) return false;
  const card = channelCardOf(suspendPayload);
  return !card || !offersToolResume(card, expected.actionId);
}
