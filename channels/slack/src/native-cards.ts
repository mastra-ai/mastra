import { AsyncLocalStorage } from 'node:async_hooks';
import { cardToBlockKit } from '@chat-adapter/slack';
import type { SlackAdapter, SlackBlock } from '@chat-adapter/slack';

import { approvalRequestOf, fillApprovalCard, setApprovalCardStore } from './block-kit';
import type { ApprovalCardStore } from './block-kit';

type Card = Parameters<typeof cardToBlockKit>[0];
type PostableMessage = Parameters<SlackAdapter['postMessage']>[1];
type TextObject = { type: 'plain_text' | 'mrkdwn'; text: string; emoji?: boolean };

// Slack's card block limits: https://docs.slack.dev/reference/block-kit/blocks/card-block
const TITLE_MAX_CHARS = 150;
const BODY_MAX_CHARS = 200;
const MAX_BUTTONS = 3;

/**
 * Convert a card to Slack's native `card` block, or return `undefined` when it
 * holds anything the native card can't show: elements other than text and
 * buttons, more than three buttons, buttons above text, or text over Slack's limits.
 * Text and buttons are rendered by the adapter's own `cardToBlockKit`, so emoji,
 * bold, button styles, values and action ids match the header-and-section card.
 */
export function toNativeCardBlock(card: Card): SlackBlock | undefined {
  const { title, subtitle, imageUrl, children } = card;
  // The adapter cuts a longer title to fit its header, so check the title before conversion.
  if ((title?.length ?? 0) > TITLE_MAX_CHARS) return undefined;

  const last = children.at(-1);
  const actions = last?.type === 'actions' ? last : undefined;
  const texts = actions ? children.slice(0, -1) : children;
  if (!texts.every(child => child.type === 'text')) return undefined;
  if (
    actions &&
    (actions.children.length > MAX_BUTTONS ||
      !actions.children.every(child => child.type === 'button' || child.type === 'link-button'))
  ) {
    return undefined;
  }
  // Muted text becomes the card's subtext, which Slack draws below the body.
  const firstMuted = texts.findIndex(text => text.style === 'muted');
  if (firstMuted >= 0 && texts.slice(firstMuted).some(text => text.style !== 'muted')) return undefined;

  const blocks = cardToBlockKit(card);
  const titleBlock = title ? blocks.shift() : undefined;
  const subtitleBlock = subtitle ? blocks.shift() : undefined;
  const heroBlock = imageUrl ? blocks.shift() : undefined;
  const actionsBlock = actions ? blocks.pop() : undefined;
  // One block per text child: a section for body text, a context for muted text.
  const lines = blocks.map(blockText);
  const body = lines.slice(0, firstMuted >= 0 ? firstMuted : undefined).join('\n');
  const subtext = firstMuted >= 0 ? lines.slice(firstMuted).join('\n') : '';
  const subtitleText = subtitleBlock ? blockText(subtitleBlock) : '';
  if (subtitleText.length > TITLE_MAX_CHARS || body.length > BODY_MAX_CHARS || subtext.length > BODY_MAX_CHARS) {
    return undefined;
  }
  if (!title && !body && !actions && !imageUrl) return undefined;

  return {
    type: 'card',
    ...(titleBlock && { title: titleBlock.text }),
    ...(subtitleText && { subtitle: mrkdwn(subtitleText) }),
    ...(heroBlock && { hero_image: { type: 'image', image_url: heroBlock.image_url, alt_text: heroBlock.alt_text } }),
    ...(body && { body: mrkdwn(body) }),
    ...(subtext && { subtext: mrkdwn(subtext) }),
    ...(actionsBlock && { actions: actionsBlock.elements }),
  };
}

function mrkdwn(text: string): TextObject {
  return { type: 'mrkdwn', text };
}

function blockText(block: SlackBlock): string {
  // SAFETY: cardToBlockKit renders body text as a section with a mrkdwn text object,
  // and muted text or a subtitle as a context with one mrkdwn element.
  const text = (block.type === 'section' ? block.text : (block.elements as TextObject[])[0]) as TextObject;
  return text.text;
}

function messageCard(message: PostableMessage): Card | undefined {
  if (typeof message === 'string') return undefined;
  if ('card' in message) return message.card;
  return 'type' in message && message.type === 'card' ? message : undefined;
}

const cardBlocks = new AsyncLocalStorage<SlackBlock[]>();

type AdapterInternals = {
  withToken: <T extends Record<string, unknown>>(options: T) => Promise<T>;
  logger: SlackAdapter['logger'];
};

/**
 * Make the adapter send cards as native Block Kit. An approval card uses the
 * approval card saved in `approvalCards` with `setApprovalCard`, if there is one.
 * With `nativeCards`, any other card that fits becomes one native `card` block.
 * Everything else, and every other field of the request (fallback `text`,
 * thread, token, team), is still built by the adapter.
 */
export function withNativeCards(
  adapter: SlackAdapter,
  nativeCards: boolean,
  approvalCards?: ApprovalCardStore,
): SlackAdapter {
  // SAFETY: `withToken` is the protected step every card send passes its final chat.* arguments
  // through, and the adapter has no public hook for it (@chat-adapter/slack 4.44). `logger` is
  // its protected logger.
  const internals = adapter as unknown as AdapterInternals;
  if (!(internals.withToken instanceof Function)) {
    internals.logger?.warn('This Slack adapter has no withToken step, posting cards as header and section blocks');
    return adapter;
  }
  if (approvalCards) setApprovalCardStore(adapter, approvalCards);
  const withToken = internals.withToken.bind(adapter);
  internals.withToken = options => {
    const blocks = cardBlocks.getStore();
    return withToken(blocks && 'blocks' in options ? { ...options, blocks } : options);
  };

  /** The saved approval card. It's optional, so a state store that fails means none. */
  async function savedApprovalCard(): Promise<SlackBlock[] | undefined> {
    try {
      return await approvalCards?.get();
    } catch (error) {
      internals.logger.warn('Could not read the saved approval card, posting the default card', { error });
      return undefined;
    }
  }

  /** Send with these blocks, or `undefined` when Slack refuses them, so the card can fall back. */
  async function sendWithBlocks<R>(blocks: SlackBlock[], what: string, sendMessage: () => Promise<R>) {
    try {
      return { sent: await cardBlocks.run(blocks, sendMessage) };
    } catch (error) {
      // A card Slack refuses must still post, above all an approval: fall back to the next card.
      if (!(error instanceof Error && error.message.includes('invalid_blocks'))) throw error;
      internals.logger.warn(`Slack rejected the ${what}, falling back`, { error });
      return undefined;
    }
  }

  async function send<R>(message: PostableMessage, sendMessage: () => Promise<R>): Promise<R> {
    const card = messageCard(message);
    if (!card) return sendMessage();
    const request = approvalRequestOf(card);
    const saved = request && (await savedApprovalCard());
    const custom =
      request && saved && (await sendWithBlocks(fillApprovalCard(saved, request), 'saved approval card', sendMessage));
    if (custom) return custom.sent;
    const block = nativeCards ? toNativeCardBlock(card) : undefined;
    const native = block && (await sendWithBlocks([block], 'native card', sendMessage));
    return native ? native.sent : sendMessage();
  }

  const postMessage = adapter.postMessage.bind(adapter);
  const postEphemeral = adapter.postEphemeral.bind(adapter);
  const editMessage = adapter.editMessage.bind(adapter);
  adapter.postMessage = (threadId, message) => send(message, () => postMessage(threadId, message));
  adapter.postEphemeral = (threadId, userId, message) => send(message, () => postEphemeral(threadId, userId, message));
  adapter.editMessage = (threadId, messageId, message) =>
    send(message, () => editMessage(threadId, messageId, message));
  return adapter;
}
