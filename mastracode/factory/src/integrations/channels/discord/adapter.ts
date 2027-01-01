import { setTimeout as sleep } from 'node:timers/promises';

import { DiscordAdapter, DiscordFormatConverter } from '@chat-adapter/discord';
import type { AdapterPostableMessage, ButtonElement, CardElement, FileUpload } from 'chat';

import { muteCommand } from '../handlers.js';
import { splitMessage } from './split-message.js';

/** Discord sends a button's id and value back as one string, joined by a newline, of at most this length. */
const BUTTON_MAX_LENGTH = 100;
/** How long to wait when Discord asks to slow down. The run hangs meanwhile, so a longer wait fails the post. */
const RATE_LIMIT_MAX_SECONDS = 10;

/** Keeps the `#` of headings, which the adapter drops. Discord has three levels, so deeper ones become the third. */
class HeadingFormatConverter extends DiscordFormatConverter {
  protected override defaultNodeToText(...[node, convert]: Parameters<DiscordFormatConverter['defaultNodeToText']>) {
    const text = super.defaultNodeToText(node, convert);
    return node.type === 'heading' ? `${'#'.repeat(Math.min(node.depth, 3))} ${text}` : text;
  }
}

/** The Discord adapter for a bot that gets its messages and clicks over the Gateway. */
export class GatewayDiscordAdapter extends DiscordAdapter {
  protected override readonly formatConverter = new HeadingFormatConverter();

  /** Nothing genuine arrives over HTTP, so this refuses everything, even with the bot token. */
  override async handleWebhook(): Promise<Response> {
    return new Response('Unauthorized', { status: 401 });
  }

  /**
   * The adapter opens a thread for every mention in a channel, and a mute would leave it empty. Told
   * that it isn't a mention, it opens none, and the Chat SDK still finds the tag in the text. A reply
   * to the bot or a mention of its role has no tag to find, so those stay mentions.
   */
  protected override async handleGatewayMessage(
    ...[message, isMentioned]: Parameters<DiscordAdapter['handleGatewayMessage']>
  ) {
    const tagsBot = new RegExp(`<@!?${this.applicationId}>`).test(message.content);
    const isMute = tagsBot && muteCommand(typedText(message.content)) !== undefined;
    await super.handleGatewayMessage(message, isMentioned && !isMute);
  }

  /** Posts text over Discord's limit as several messages, with any files on the last. Returns the first. */
  override async postMessage(threadId: string, message: AdapterPostableMessage) {
    // A card renders as no text, so it is never split.
    const parts = splitMessage(this.formatConverter.renderPostable(message));
    // A button that is too long makes the adapter throw, and the approval card never appears.
    if (parts.length < 2) return super.postMessage(threadId, fitApprovalButtons(message));
    const files = typeof message === 'object' && 'files' in message ? message.files : undefined;
    const first = await this.#postPart(threadId, parts[0]!);
    for (const part of parts.slice(1, -1)) await this.#postPart(threadId, part);
    await this.#postPart(threadId, parts.at(-1)!, files);
    return first;
  }

  /** Several messages in a row can hit Discord's rate limit, which the adapter doesn't wait for. */
  async #postPart(threadId: string, text: string, files?: FileUpload[]) {
    // The text is already in Discord's markdown. An `html` node goes out as it is, and `raw` doesn't.
    const part: AdapterPostableMessage = {
      ast: { type: 'root', children: [{ type: 'html', value: text }] },
      files,
    };
    try {
      return await super.postMessage(threadId, part);
    } catch (error) {
      const wait = / 429 .*"retry_after":\s*([\d.]+)/s.exec(String(error))?.[1];
      if (!wait || Number(wait) > RATE_LIMIT_MAX_SECONDS) throw error;
      await sleep(Number(wait) * 1000);
      return super.postMessage(threadId, part);
    }
  }

  override async editMessage(threadId: string, messageId: string, message: AdapterPostableMessage) {
    return super.editMessage(threadId, messageId, fitApprovalButtons(message));
  }

  /** Discord keeps what an edit leaves out, so an edit has to clear the old card and its buttons. */
  protected override buildMessagePayload(
    ...[message, options]: Parameters<DiscordAdapter['buildMessagePayload']>
  ): ReturnType<DiscordAdapter['buildMessagePayload']> {
    const built = super.buildMessagePayload(message, options);
    // Only edits set this.
    if (options?.clearContentForCard) {
      built.payload.embeds ??= [];
      built.payload.components ??= [];
    }
    return built;
  }
}

/** What the sender typed, with the mentions taken out. */
export function typedText(text: string): string {
  return text.replace(/<@[!&]?\d+>/g, ' ').trim();
}

function fitApprovalButtons(message: AdapterPostableMessage): AdapterPostableMessage {
  if (typeof message === 'string') return message;
  if ('card' in message) return { ...message, card: fitCard(message.card) };
  return 'type' in message && message.type === 'card' ? fitCard(message) : message;
}

function fitCard(card: CardElement): CardElement {
  const children = card.children.map(child =>
    child.type === 'actions'
      ? { ...child, children: child.children.map(item => (item.type === 'button' ? fitButton(item) : item)) }
      : child,
  );
  return { ...card, children };
}

/**
 * Shortens an approval button's value to fit. The arguments go first: the card shows them, and a
 * click finds them in the thread's history. `call` and the start of the tool name (`agent-` for a
 * sub-agent) stay, since they stop a late click from approving a later call (#34411).
 */
function fitButton(button: ButtonElement): ButtonElement {
  const room = BUTTON_MAX_LENGTH - `${button.id}\n`.length;
  if (!/^tool_(approve|deny):/.test(button.id) || !button.value || button.value.length <= room) return button;
  const { toolName, call } = JSON.parse(button.value) as { toolName: string; call?: string };
  const excess = JSON.stringify({ toolName, call }).length - room;
  const fittingName = excess > 0 ? toolName.slice(0, -excess) : toolName;
  // No card is safer than one whose late click approves the wrong call.
  if (toolName.startsWith('agent-') && !fittingName.startsWith('agent-')) return button;
  return { ...button, value: JSON.stringify({ toolName: fittingName, call }) };
}
