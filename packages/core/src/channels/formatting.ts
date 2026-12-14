import type { ButtonElement, ButtonStyle, CardElement } from 'chat';
import { z } from 'zod';

import { chatModule } from './chat-lazy';
import type { PostableMessage } from './types';

// ---------------------------------------------------------------------------
// Lazy accessors for Chat SDK card primitives (loaded after initialize())
// ---------------------------------------------------------------------------

const ui = () => chatModule();

// ---------------------------------------------------------------------------
// Constants & helpers
// ---------------------------------------------------------------------------

const TOOL_PREFIXES = ['mastra_workspace_'];
const MAX_ARG_SUMMARY_LENGTH = 35;
const MAX_TASK_TITLE_LENGTH = 80;
const MAX_RESULT_LENGTH = 300;

export function stripToolPrefix(name: string): string {
  for (const prefix of TOOL_PREFIXES) {
    if (name.startsWith(prefix)) {
      return name.slice(prefix.length);
    }
  }
  return name;
}

/** Tool args arrive either as an object or as the raw JSON string the model emitted. */
function parseArgs(args: unknown): Record<string, unknown> | undefined {
  try {
    const obj = typeof args === 'string' ? JSON.parse(args) : args;
    return obj && typeof obj === 'object' ? (obj as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function formatArgsSummary(args: unknown): string {
  try {
    const obj = parseArgs(args);
    if (!obj) return '';

    const entries = Object.entries(obj).filter(
      ([key, val]) => key !== '__mastraMetadata' && val != null && val !== false && val !== '',
    );
    if (entries.length === 0) return '';

    const [, first] = entries[0]!;
    let display = typeof first === 'string' ? first : JSON.stringify(first);
    if (display.length > MAX_ARG_SUMMARY_LENGTH) {
      display = display.slice(0, MAX_ARG_SUMMARY_LENGTH) + '…';
    }
    return display;
  } catch {
    return '';
  }
}

/**
 * One-line title for a tool's row in a plan/task widget. A tool that
 * describes itself (e.g. `execute_command`'s `description`) gets that line
 * verbatim — "Listing files in /workspace" reads better than
 * "execute_command ls -la". Otherwise fall back to `name args`.
 *
 * Not every `description` is a one-liner — issue/PR creators and MCP tools
 * take multi-paragraph bodies under that name — so only the first non-blank
 * line is used, with runs of whitespace collapsed.
 */
export function formatTaskTitle(displayName: string, argsSummary: string, args: unknown): string {
  const description = parseArgs(args)?.description;
  if (typeof description === 'string') {
    const line = description
      .split('\n')
      .map(l => l.replace(/\s+/g, ' ').trim())
      .find(Boolean);
    if (line) return line.length > MAX_TASK_TITLE_LENGTH ? line.slice(0, MAX_TASK_TITLE_LENGTH) + '…' : line;
  }
  return argsSummary ? `${displayName} ${argsSummary}` : displayName;
}

export function formatResult(result: unknown, isError?: boolean): string {
  const prefix = isError ? 'Error: ' : '';
  if (result == null) return `${prefix}(no output)`;
  let text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
  text = text.trim();
  if (text.length > MAX_RESULT_LENGTH) {
    text = text.slice(0, MAX_RESULT_LENGTH) + '…';
  }
  return `${prefix}${text}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

// ---------------------------------------------------------------------------
// Tool header formatting
// ---------------------------------------------------------------------------

/** Format the tool header line: **toolName** `args` */
export function formatToolHeader(toolName: string, argsSummary: string): string {
  return argsSummary ? `*${toolName}* \`${argsSummary}\`` : `*${toolName}*`;
}

// ---------------------------------------------------------------------------
// Tool message formatting (cards vs plain text)
// ---------------------------------------------------------------------------

/** Format a "running" tool call message */
export function formatToolRunning(toolName: string, argsSummary: string, useCards: boolean): PostableMessage {
  const header = formatToolHeader(toolName, argsSummary);
  if (useCards) {
    return ui().Card({ children: [ui().CardText(`${header} ⋯`)] });
  }
  return `${header} ⋯`;
}

/** Format a tool result message */
export function formatToolResult(
  toolName: string,
  argsSummary: string,
  resultText: string,
  isError: boolean,
  durationMs: number | undefined,
  useCards: boolean,
): PostableMessage {
  const status = durationMs != null ? `${formatDuration(durationMs)} ${isError ? '✗' : '✓'}` : isError ? '✗' : '✓';
  const header = formatToolHeader(toolName, argsSummary);

  if (useCards) {
    const headerWithStatus = `${header} · ${status}`;
    const resultBody = isError ? resultText : `\`\`\`\n${resultText}\n\`\`\``;
    return ui().Card({
      children: [ui().CardText(headerWithStatus), ui().CardText(resultBody, { style: isError ? 'bold' : 'plain' })],
    });
  }

  // Plain text format
  const resultBody = isError && !resultText.startsWith('Error: ') ? `Error: ${resultText}` : resultText;
  return `${header} · ${status}\n${resultBody}`;
}

/**
 * Action id of a button that continues a stopped run. Put it on an error card
 * (see `formatError`); a click sends {@link CONTINUE_RUN_MESSAGE} to the agent
 * from the clicker, through the same handler as a reply in the thread.
 */
export const CONTINUE_RUN_ACTION_ID = 'run_continue';

/** What a click on a {@link CONTINUE_RUN_ACTION_ID} button says to the agent. */
export const CONTINUE_RUN_MESSAGE = 'Continue.';

/**
 * Prefix of the action id of a {@link toolResumeButton}:
 * `resume:<toolCallId>:<action>.<tag>`, where `<tag>` is random per button.
 */
export const TOOL_RESUME_ACTION_PREFIX = 'resume:';

const TOOL_RESUME_ACTION_PATTERN = /^[a-z][a-z0-9_-]{0,15}$/;

/** A button's random tag: 4 base64url characters (24 bits). */
const TOOL_RESUME_TAG_PATTERN = /^[A-Za-z0-9_-]{4}$/;

/** Telegram's limit on a button's `callback_data`, the tightest of the supported platforms. */
const MAX_CALLBACK_DATA_BYTES = 64;

/** Bytes Telegram's adapter sends for a button id: it wraps it as `chat:{"a":"<id>"}`. */
const callbackDataBytes = (id: string) => new TextEncoder().encode(`chat:${JSON.stringify({ a: id })}`).length;

const randomTag = (): string => {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(3));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
};

/**
 * Build a button for a paused tool's `channelCard` (see {@link ChannelSuspendPayload}).
 * A click resumes the paused tool call with `{ action }`.
 *
 * Each button gets a random tag in its id, stored with the suspend payload, so a
 * click only answers the pause whose card it was on: a late click on an earlier
 * step's button is ignored even when the next step shows an identical card.
 * Build the card's buttons each time the tool pauses.
 *
 * @throws when `toolCallId` is empty, when `action` does not match
 * `/^[a-z][a-z0-9_-]{0,15}$/`, or when the button's id is too long for
 * Telegram, whose button data is limited to 64 bytes (51 for the id, including
 * its 5-byte tag). The limit is checked on every platform, so a card works
 * wherever it's shown. With 30-character tool call ids (Anthropic's), keep
 * actions to 8 characters.
 */
export function toolResumeButton({
  toolCallId,
  action,
  label,
  style,
}: {
  /** The paused tool call's id, from the tool's `execute` context. */
  toolCallId: string;
  /** What the tool is resumed with, as `{ action }`. */
  action: string;
  label: string;
  style?: ButtonStyle;
}): ButtonElement {
  if (!toolCallId) throw new Error('toolResumeButton: toolCallId is required');
  if (!TOOL_RESUME_ACTION_PATTERN.test(action)) {
    throw new Error(`toolResumeButton: action "${action}" must match ${TOOL_RESUME_ACTION_PATTERN}`);
  }
  const id = `${TOOL_RESUME_ACTION_PREFIX}${toolCallId}:${action}.${randomTag()}`;
  const bytes = callbackDataBytes(id);
  if (bytes > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(
      `toolResumeButton: the button id "${id}" takes ${bytes} bytes of Telegram button data; it accepts at most ${MAX_CALLBACK_DATA_BYTES}`,
    );
  }
  return { type: 'button', id, label, ...(style ? { style } : {}) };
}

/** Split a {@link toolResumeButton} action id into its tool call id, action, and random tag. */
export function parseToolResumeActionId(
  actionId: string,
): { toolCallId: string; action: string; tag: string } | undefined {
  if (!actionId.startsWith(TOOL_RESUME_ACTION_PREFIX)) return undefined;
  const rest = actionId.slice(TOOL_RESUME_ACTION_PREFIX.length);
  const separator = rest.lastIndexOf(':');
  const toolCallId = rest.slice(0, separator);
  const [action = '', tag = '', ...extra] = rest.slice(separator + 1).split('.');
  if (separator <= 0 || extra.length > 0 || !TOOL_RESUME_ACTION_PATTERN.test(action)) return undefined;
  if (!TOOL_RESUME_TAG_PATTERN.test(tag)) return undefined;
  return { toolCallId, action, tag };
}

/** Whether `card` has a button with exactly `actionId`: a click on it answers the pause that card shows. */
export function offersToolResume(card: CardElement, actionId: string): boolean {
  const visit = (node: unknown): boolean => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    const { type, id, children } = node as { type?: unknown; id?: unknown; children?: unknown };
    if (type === 'button' && id === actionId) return true;
    return Array.isArray(children) && children.some(visit);
  };
  return visit(card);
}

/** A card without its buttons, shown while a click on it is being answered. */
export function withoutButtons(card: CardElement): CardElement {
  const strip = (children: unknown[]): unknown[] =>
    children
      .filter(child => {
        const type = (child as { type?: unknown } | null)?.type;
        return type !== 'actions' && type !== 'button';
      })
      .map(child => {
        const nested = (child as { children?: unknown }).children;
        return Array.isArray(nested) ? { ...(child as object), children: strip(nested) } : child;
      });
  return { ...card, children: strip(card.children) as CardElement['children'] };
}

/** The tool an approval card asks about, carried on its buttons so any instance can name it on a click. */
const postedApprovalToolSchema = z.object({ toolName: z.string(), argsSummary: z.string() });
type PostedApprovalTool = z.infer<typeof postedApprovalToolSchema>;

/** The tool an approval card's button carries, or undefined for a card posted without one. */
export function postedApprovalTool(value: string | undefined): PostedApprovalTool | undefined {
  if (!value) return undefined;
  try {
    return postedApprovalToolSchema.safeParse(JSON.parse(value)).data;
  } catch {
    // Not JSON, so not a value this formatter wrote.
    return undefined;
  }
}

/** Format a tool approval request message */
export function formatToolApproval(
  toolName: string,
  argsSummary: string,
  toolCallId: string,
  useCards: boolean,
): PostableMessage {
  const header = formatToolHeader(toolName, argsSummary);

  if (useCards) {
    const value = JSON.stringify({ toolName, argsSummary } satisfies PostedApprovalTool);
    return ui().Card({
      children: [
        ui().CardText(header),
        ui().CardText('Requires approval to run.'),
        ui().Actions([
          ui().Button({ id: `tool_approve:${toolCallId}`, label: 'Approve', style: 'primary', value }),
          ui().Button({ id: `tool_deny:${toolCallId}`, label: 'Deny', style: 'danger', value }),
        ]),
      ],
    });
  }

  // Plain text — no buttons possible, just show the request
  return `${header}\n⏸ Requires approval to run. Reply "approve" or "deny".`;
}

/** Format an "approved" status message (shown while tool runs) */
export function formatToolApproved(
  toolName: string,
  argsSummary: string,
  useCards: boolean,
  byUser?: string,
): PostableMessage {
  const header = formatToolHeader(toolName, argsSummary);
  const suffix = byUser ? ` by ${byUser}` : '';

  if (useCards) {
    return ui().Card({ children: [ui().CardText(`${header} ⋯`), ui().CardText(`✓ Approved${suffix}`)] });
  }

  return `${header} ⋯\n✓ Approved${suffix}`;
}

/**
 * Format an approved call's card once the call ends: the decision, then whether
 * the call completed. A call approved and then blocked (its tool taken away, or
 * failing) says so instead of staying "Approved".
 */
export function formatToolApprovalSettled(
  toolName: string,
  argsSummary: string,
  completed: boolean,
  byUser: string | undefined,
  useCards: boolean,
): PostableMessage {
  const header = formatToolHeader(toolName, argsSummary);
  const approved = `✓ Approved${byUser ? ` by ${byUser}` : ''}`;
  const lines = completed ? [`${header} ✓`, approved] : [`${header} ✗`, approved, "✗ It didn't complete."];

  if (useCards) {
    return ui().Card({ children: lines.map(line => ui().CardText(line)) });
  }

  return lines.join('\n');
}

/** Format a "denied" status message */
export function formatToolDenied(
  toolName: string,
  argsSummary: string,
  byUser: string | undefined,
  useCards: boolean,
): PostableMessage {
  const header = formatToolHeader(toolName, argsSummary);
  const suffix = byUser ? ` by ${byUser}` : '';

  if (useCards) {
    return ui().Card({ children: [ui().CardText(`${header} ✗`), ui().CardText(`✗ Denied${suffix}`)] });
  }

  return `${header} ✗\n✗ Denied${suffix}`;
}
