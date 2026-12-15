import { AsyncLocalStorage } from 'node:async_hooks';
import { cardToBlockKit } from '@chat-adapter/slack';
import type { SlackAdapter, SlackBlock } from '@chat-adapter/slack';

type Card = Parameters<typeof cardToBlockKit>[0];
type PostableMessage = Parameters<SlackAdapter['postMessage']>[1];
type TextObject = { type: 'plain_text' | 'mrkdwn'; text: string; emoji?: boolean };

// Slack's card block limits: https://docs.slack.dev/reference/block-kit/blocks/card-block
const TITLE_MAX_CHARS = 150;
const BODY_MAX_CHARS = 200;
const MAX_BUTTONS = 3;
// Slack's container block limits: https://docs.slack.dev/reference/block-kit/blocks/container-block
const MAX_CONTAINER_CHILDREN = 10;
const CONTAINER_CHILD_TYPES = new Set([
  'actions',
  'context',
  'divider',
  'file',
  'header',
  'image',
  'input',
  'layout',
  'rich_text',
  'section',
  'table',
  'video',
]);

/**
 * Convert a card to Slack's native `card` block, or return `undefined` when it
 * holds anything the native card can't show: elements other than text and
 * buttons, more than three buttons, buttons above text, code blocks, or text over Slack's limits.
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
  // Slack doesn't document code blocks in a card body, so code goes in a container instead.
  if (texts.some(text => text.content.includes('```'))) return undefined;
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

/**
 * Convert a titled card to Slack's `container` block: the card's title and
 * subtitle, with the rest of the card's blocks inside it. Returns `undefined`
 * for a card without a title, a title or subtitle over Slack's limits, more
 * than ten blocks, or a block a container can't hold, such as a chart.
 */
export function toContainerBlock(card: Card): SlackBlock | undefined {
  const { title, subtitle } = card;
  if (!title || title.length > TITLE_MAX_CHARS) return undefined;

  const [titleBlock, ...childBlocks] = cardToBlockKit(card);
  const subtitleBlock = subtitle ? childBlocks.shift() : undefined;
  const subtitleText = subtitleBlock ? blockText(subtitleBlock) : '';
  if (subtitleText.length > TITLE_MAX_CHARS) return undefined;
  if (
    childBlocks.length === 0 ||
    childBlocks.length > MAX_CONTAINER_CHILDREN ||
    !childBlocks.every(block => CONTAINER_CHILD_TYPES.has(block.type))
  ) {
    return undefined;
  }

  return {
    type: 'container',
    title: titleBlock!.text,
    ...(subtitleText && { subtitle: mrkdwn(subtitleText) }),
    child_blocks: childBlocks,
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

const nativeCardBlocks = new AsyncLocalStorage<SlackBlock[]>();

function sendingNativeCard<R>(message: PostableMessage, send: () => Promise<R>): Promise<R> {
  const card = messageCard(message);
  const block = card && (toNativeCardBlock(card) ?? toContainerBlock(card));
  return block ? nativeCardBlocks.run([block], send) : send();
}

type WithToken = <T extends Record<string, unknown>>(options: T) => Promise<T>;

/**
 * Make the adapter post, edit and post-ephemeral cards as one native `card`
 * block when they fit, or else as one `container` block. Everything else, and every other field of the request
 * (fallback `text`, thread, token, team), is still built by the adapter.
 */
export function withNativeCards(adapter: SlackAdapter): SlackAdapter {
  // SAFETY: `withToken` is the protected step every card send passes its final chat.* arguments
  // through, and the adapter has no public hook for it (@chat-adapter/slack 4.44).
  const internals = adapter as unknown as { withToken: WithToken };
  const withToken = internals.withToken.bind(adapter);
  internals.withToken = options => {
    const blocks = nativeCardBlocks.getStore();
    return withToken(blocks && 'blocks' in options ? { ...options, blocks } : options);
  };

  const postMessage = adapter.postMessage.bind(adapter);
  const postEphemeral = adapter.postEphemeral.bind(adapter);
  const editMessage = adapter.editMessage.bind(adapter);
  adapter.postMessage = (threadId, message) => sendingNativeCard(message, () => postMessage(threadId, message));
  adapter.postEphemeral = (threadId, userId, message) =>
    sendingNativeCard(message, () => postEphemeral(threadId, userId, message));
  adapter.editMessage = (threadId, messageId, message) =>
    sendingNativeCard(message, () => editMessage(threadId, messageId, message));
  return adapter;
}
