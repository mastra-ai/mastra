import type { AdapterPostableMessage, ButtonElement, CardElement } from 'chat';

/** Discord sends a button's id and value back as one string, joined by a newline, of at most this length. */
const BUTTON_MAX_LENGTH = 100;

/** A button that is too long makes the adapter throw, and the approval card never appears. */
export function fitApprovalButtons(message: AdapterPostableMessage): AdapterPostableMessage {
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
