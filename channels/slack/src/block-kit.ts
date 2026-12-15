import type { cardToBlockKit, SlackAdapter, SlackBlock } from '@chat-adapter/slack';
import { z } from 'zod';

type Card = Parameters<typeof cardToBlockKit>[0];
type Button = { label: string; style?: string; value?: string };

const APPROVE_PREFIX = 'tool_approve:';
const DENY_PREFIX = 'tool_deny:';

/** Block Kit blocks an agent posts: Slack checks them, and its error goes back to the agent. */
export const blockKitBlocksSchema = z
  .array(z.object({ type: z.string().min(1) }).catchall(z.unknown()))
  .min(1)
  .max(50)
  .describe('Slack Block Kit blocks, as in a chat.postMessage `blocks` field');

/** The approval a card from core asks for, read off its Approve and Deny buttons. */
export interface ApprovalRequest {
  toolName: string;
  args: string;
  approve: Button & { id: string };
  deny: Button & { id: string };
}

const approvalToolSchema = z.object({ toolName: z.string(), argsSummary: z.string() });

export function approvalRequestOf(card: Card): ApprovalRequest | undefined {
  const buttons = card.children.flatMap(child => (child.type === 'actions' ? child.children : []));
  const approve = buttons.find(button => button.type === 'button' && button.id.startsWith(APPROVE_PREFIX));
  const deny = buttons.find(button => button.type === 'button' && button.id.startsWith(DENY_PREFIX));
  if (approve?.type !== 'button' || deny?.type !== 'button') return undefined;
  let tool;
  try {
    tool = approvalToolSchema.safeParse(JSON.parse(approve.value ?? '')).data;
  } catch {
    // Not the JSON core's approval card carries, so not a card a template can fill.
    return undefined;
  }
  if (!tool) return undefined;
  return { toolName: tool.toolName, args: tool.argsSummary, approve, deny };
}

/** Where a saved approval card lives in the Chat state: one per Slack app, so per agent and workspace. */
export function approvalCardKey(adapter: SlackAdapter): string {
  return `slack:approval-card:${adapter.botUserId ?? adapter.userName}`;
}

/**
 * Fill a saved approval card for one request: `{{tool}}` and `{{args}}` become
 * the tool and its arguments, and the buttons with action_id `approve` and
 * `deny` get the request's action ids and values. The buttons keep Mastra's
 * labels and styles, so a template can't make Deny look like Approve.
 * `{{tool}}` and `{{args}}` must be in the card's text outside those buttons,
 * so the approver always sees what they approve.
 */
export function fillApprovalCard(blocks: SlackBlock[], request: ApprovalRequest) {
  // A value JSON-encoded without its quotes can go anywhere inside a JSON string.
  const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
  // A replacer function, so `$` in the arguments stays literal, and one pass, so a filled value is never refilled.
  const json = JSON.stringify(blocks).replace(/\{\{(tool|args)\}\}/g, (_match, name) =>
    inJson(name === 'tool' ? request.toolName : request.args),
  );
  const found = new Set<string>();
  const filled: SlackBlock[] = JSON.parse(json, (_key, value) => {
    const button = answerButton(value, request);
    if (!button) return value;
    found.add(value.action_id);
    const { style: _style, ...rest } = value;
    return {
      ...rest,
      action_id: button.id,
      text: { type: 'plain_text', text: button.label, emoji: true },
      ...(button.value && { value: button.value }),
      ...(button.style && { style: button.style }),
    };
  });
  const issues = [
    ...(found.has('approve') ? [] : ['Add a button with action_id "approve".']),
    ...(found.has('deny') ? [] : ['Add a button with action_id "deny".']),
    ...(['{{tool}}', '{{args}}'] as const)
      .filter(placeholder => !shownText(blocks, request).includes(placeholder))
      .map(placeholder => `Show ${placeholder} in the card's text, outside the approve and deny buttons.`),
  ];
  return { blocks: filled, issues };
}

/** The approval's Approve or Deny button a template button stands for, if it is one. */
function answerButton(value: { type?: unknown; action_id?: unknown } | null, request: ApprovalRequest) {
  if (value?.type !== 'button') return undefined;
  return value.action_id === 'approve' ? request.approve : value.action_id === 'deny' ? request.deny : undefined;
}

/** The `text` strings a template shows, leaving out the Approve and Deny buttons, whose text is replaced. */
function shownText(blocks: SlackBlock[], request: ApprovalRequest): string {
  const texts: string[] = [];
  JSON.stringify(blocks, (key, value) => {
    if (answerButton(value, request)) return undefined;
    const text = key === 'text' ? z.string().safeParse(value) : undefined;
    if (text?.success) texts.push(text.data);
    return value;
  });
  return texts.join('\n');
}

type PostResult = { ok: true; messageId: string } | { ok: false; error: string; details?: string[] };

/** Post blocks, returning Slack's error and its details for the agent to fix instead of throwing. */
export async function postBlocks(
  client: SlackAdapter['webClient'],
  message: { channel: string; thread_ts?: string; text: string; blocks: SlackBlock[] },
): Promise<PostResult> {
  try {
    const result = await client.chat.postMessage({ ...message, unfurl_links: false, unfurl_media: false });
    return { ok: true, messageId: result.ts ?? '' };
  } catch (error) {
    // SAFETY: the Slack Web API client rejects a refused call with Slack's response body as `data`.
    const data = (
      error as { data?: { error?: string; errors?: string[]; response_metadata?: { messages?: string[] } } }
    ).data;
    const details = [...(data?.errors ?? []), ...(data?.response_metadata?.messages ?? [])];
    return {
      ok: false,
      error: data?.error ?? (error instanceof Error ? error.message : String(error)),
      ...(details.length && { details }),
    };
  }
}
