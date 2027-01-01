import type { HandlerMessage } from '../platform.js';

/**
 * Read the Slack team id off a raw platform payload (Events API envelope or
 * slash-command body — both carry `team_id`), duck-typed to build the
 * workspace-scoped account-link key. It survives onto a normalized chat
 * Message only on `message.raw`.
 */
export function rawTeamId(rawPayload: unknown): string | undefined {
  if (!rawPayload || typeof rawPayload !== 'object') return undefined;
  const raw = rawPayload as { team_id?: unknown; team?: unknown };
  if (typeof raw.team_id === 'string' && raw.team_id) return raw.team_id;
  if (typeof raw.team === 'string' && raw.team) return raw.team;
  if (raw.team && typeof raw.team === 'object') {
    const id = (raw.team as { id?: unknown }).id;
    if (typeof id === 'string' && id) return id;
  }
  return undefined;
}

/**
 * What the sender typed, with the mentions taken out. Reads Slack's raw text,
 * where a mention is still `<@U…>`: the normalized `message.text` spells it as
 * the bot's display name, which can hold spaces and punctuation
 * (`@Mastra Factory(Caleb)`), and carries any clip transcript.
 */
export function typedText(message: HandlerMessage): string {
  const raw = message.raw as { text?: unknown } | undefined;
  const text = typeof raw?.text === 'string' ? raw.text : message.text;
  return text
    .replace(/<@[^>]+>|<!(?:here|channel|everyone|subteam\^)[^>]*>/g, ' ')
    .replace(/(?<!\w)@[\w.-]+/g, ' ')
    .trim();
}
