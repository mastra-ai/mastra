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

/**
 * Block Kit fields whose text Slack shows only after a click, or never on the
 * message: confirm dialogs, input placeholders, select options, layout fallbacks.
 */
const UNSHOWN_KEYS = new Set([
  'confirm',
  'placeholder',
  'options',
  'option_groups',
  'initial_option',
  'initial_options',
  'fallback',
]);

/**
 * An approval card template: buttons with action_id `approve` and `deny`, and
 * `{{tool}}` and `{{args}}` in text the message shows, outside those buttons,
 * whose text is replaced, so the approver always sees what they approve.
 */
export const approvalCardBlocksSchema = blockKitBlocksSchema.superRefine((blocks, ctx) => {
  const buttons = new Set<string>();
  const texts: string[] = [];
  JSON.stringify(blocks, (key, value) => {
    const answer = answerButtonId(value);
    if (answer) {
      buttons.add(answer);
      return undefined;
    }
    if (UNSHOWN_KEYS.has(key)) return undefined;
    // A container collapsed by default shows only its title until someone opens it.
    if (value?.type === 'container' && value.is_collapsible && value.default_collapsed) {
      return { ...value, child_blocks: undefined };
    }
    const text = key === 'text' ? z.string().safeParse(value) : undefined;
    if (text?.success) texts.push(text.data);
    return value;
  });
  const shown = texts.join('\n');
  for (const id of ['approve', 'deny']) {
    if (!buttons.has(id)) ctx.addIssue({ code: 'custom', message: `Add a button with action_id "${id}".` });
  }
  for (const placeholder of ['{{tool}}', '{{args}}']) {
    if (!shown.includes(placeholder)) {
      ctx.addIssue({
        code: 'custom',
        message: `Show ${placeholder} in text the card shows, outside the approve and deny buttons and not only in a confirm dialog, select option or collapsed container.`,
      });
    }
  }
});

/** Where a Slack app keeps its saved approval card, so it outlives a restart and every server sees it. */
export interface ApprovalCardStore {
  get(): Promise<SlackBlock[] | undefined>;
  set(blocks: SlackBlock[] | undefined): Promise<void>;
}

const approvalCardStores = new WeakMap<SlackAdapter, ApprovalCardStore>();

/** The saved approval card store of an adapter `SlackProvider` created, if it did. */
export function approvalCardStoreOf(adapter: SlackAdapter): ApprovalCardStore | undefined {
  return approvalCardStores.get(adapter);
}

export function setApprovalCardStore(adapter: SlackAdapter, store: ApprovalCardStore): void {
  approvalCardStores.set(adapter, store);
}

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

/**
 * Fill a saved approval card for one request: `{{tool}}` and `{{args}}` become
 * the tool and its arguments, and the buttons with action_id `approve` and
 * `deny` are rebuilt from the request's action ids, values, labels and styles,
 * dropping anything else a template set on them (an accessibility label, a
 * confirm dialog, a URL), so a template can't make Deny look like Approve.
 * Check a template with {@link approvalCardBlocksSchema} before saving it.
 */
export function fillApprovalCard(blocks: SlackBlock[], request: ApprovalRequest): SlackBlock[] {
  // A value JSON-encoded without its quotes can go anywhere inside a JSON string.
  const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
  // A replacer function, so `$` in the arguments stays literal, and one pass, so a filled value is never refilled.
  const json = JSON.stringify(blocks).replace(/\{\{(tool|args)\}\}/g, (_match, name) =>
    inJson(name === 'tool' ? request.toolName : request.args),
  );
  return JSON.parse(json, (_key, value) => {
    const answer = answerButtonId(value);
    if (!answer) return value;
    const button = request[answer];
    return {
      type: 'button',
      action_id: button.id,
      text: { type: 'plain_text', text: button.label, emoji: true },
      ...(button.value && { value: button.value }),
      ...(button.style && { style: button.style }),
    };
  });
}

/** Whether a template value is the approve or deny button, whose text and ids Mastra fills in. */
function answerButtonId(value: { type?: unknown; action_id?: unknown } | null): 'approve' | 'deny' | undefined {
  if (value?.type !== 'button') return undefined;
  return value.action_id === 'approve' || value.action_id === 'deny' ? value.action_id : undefined;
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
