import { DiscordAdapter, DiscordFormatConverter } from '@chat-adapter/discord';
import type { AdapterPostableMessage, ButtonElement, CardElement } from 'chat';

import { muteCommand } from '../handlers.js';

/** Discord sends a button's id and value back as one string, joined by a newline, of at most this length. */
const BUTTON_MAX_LENGTH = 100;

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
   * that it isn't a mention, it opens none. The Chat SDK still finds the mention in the text.
   */
  protected override async handleGatewayMessage(
    ...[message, isMentioned]: Parameters<DiscordAdapter['handleGatewayMessage']>
  ) {
    const mutesChannel = !message.channel.isThread() && muteCommand(typedText(message.content)) !== undefined;
    await super.handleGatewayMessage(message, isMentioned && !mutesChannel);
  }

  // A button that is too long makes the adapter throw, and the approval card never appears.
  override async postMessage(threadId: string, message: AdapterPostableMessage) {
    return super.postMessage(threadId, fitApprovalButtons(message));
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
