import { DiscordAdapter } from '@chat-adapter/discord';
import type { AdapterPostableMessage, ButtonElement } from 'chat';

/** Discord sends a button's id and value back as one string, joined by a newline, of at most this length. */
const BUTTON_MAX_LENGTH = 100;

/** The Discord adapter for a bot that gets its messages and clicks over the Gateway. */
export class GatewayDiscordAdapter extends DiscordAdapter {
  /** Nothing genuine arrives over HTTP, so this refuses everything, even with the bot token. */
  override async handleWebhook(): Promise<Response> {
    return new Response('Unauthorized', { status: 401 });
  }

  /** Every post and edit goes through here. The adapter throws on a button that is too long. */
  protected override buildMessagePayload(
    message: AdapterPostableMessage,
    options?: Parameters<DiscordAdapter['buildMessagePayload']>[1],
  ) {
    if (typeof message === 'string' || !('type' in message) || message.type !== 'card') {
      return super.buildMessagePayload(message, options);
    }
    const children = message.children.map(child =>
      child.type === 'actions'
        ? { ...child, children: child.children.map(item => (item.type === 'button' ? fitApprovalButton(item) : item)) }
        : child,
    );
    return super.buildMessagePayload({ ...message, children }, options);
  }
}

/**
 * Shortens an approval button's value to fit. The arguments go first: the card shows them, and a
 * click finds them in the thread's history. `call` and the start of the tool name (`agent-` for a
 * sub-agent) stay, since they stop a late click from approving a later call (#34411).
 */
function fitApprovalButton(button: ButtonElement): ButtonElement {
  const room = BUTTON_MAX_LENGTH - `${button.id}\n`.length;
  if (!/^tool_(approve|deny):/.test(button.id) || !button.value || button.value.length <= room) return button;
  const { toolName, call } = JSON.parse(button.value) as { toolName: string; call?: string };
  const excess = JSON.stringify({ toolName, call }).length - room;
  const fittingName = excess > 0 ? toolName.slice(0, -excess) : toolName;
  return { ...button, value: JSON.stringify({ toolName: fittingName, call }) };
}
