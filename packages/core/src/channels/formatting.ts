import { createHash } from 'node:crypto';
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

/** The tool an approval card asks about, carried on its buttons so any instance can name it on a click. */
const postedApprovalToolSchema = z.object({
  toolName: z.string(),
  argsSummary: z.string().optional(),
  /** {@link delegatedCallKey} of the sub-agent's own tool call, when the approval came from one. */
  call: z.string().optional(),
});
export type PostedApprovalTool = z.infer<typeof postedApprovalToolSchema>;

/** Short stand-in for a sub-agent's tool call id: Discord rejects buttons over 100 characters. */
export const delegatedCallKey = (delegatedToolCallId: string) =>
  createHash('sha256').update(delegatedToolCallId).digest('hex').slice(0, 7);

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
  delegatedToolCallId?: string,
): PostableMessage {
  const header = formatToolHeader(toolName, argsSummary);

  if (useCards) {
    // A click on a sub-agent's card reads the args from the thread's history, so its button leaves them out.
    const posted: PostedApprovalTool = delegatedToolCallId
      ? { toolName, call: delegatedCallKey(delegatedToolCallId) }
      : { toolName, argsSummary };
    const value = JSON.stringify(posted);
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

/** Discord gets a button's id and value as one string, with a line break between them, and rejects longer ones. */
const DISCORD_BUTTON_MAX_LENGTH = 100;

/** Shorten the Approve and Deny buttons of a card about to be posted, where the platform would reject it. */
export function fitApprovalButtons(message: PostableMessage, platform: string): PostableMessage {
  if (platform !== 'discord' || typeof message === 'string' || !('children' in message)) return message;
  return {
    ...message,
    children: message.children.map(child =>
      child.type === 'actions'
        ? { ...child, children: child.children.map(item => (item.type === 'button' ? fitDiscordButton(item) : item)) }
        : child,
    ),
  };
}

function fitDiscordButton<Button extends { id: string; value?: string }>(button: Button): Button {
  const posted = postedApprovalTool(button.value);
  // Only what `formatToolApproval` wrote: a user's own button can carry anything else.
  const isOurs = /^tool_(approve|deny):/.test(button.id) && !!posted && JSON.stringify(posted) === button.value;
  if (!isOurs) return button;

  const excess = (value: PostedApprovalTool) =>
    `${button.id}\n${JSON.stringify(value)}`.length - DISCORD_BUTTON_MAX_LENGTH;
  if (excess(posted) <= 0) return button;

  const short = { ...posted, argsSummary: undefined };
  if (excess(short) > 0) short.toolName = short.toolName.slice(0, -excess(short));
  // A click tells by `agent-` that the sub-agent may have moved on. A card without it could approve the wrong call.
  if (short.toolName.length < 'agent-'.length && posted.toolName !== short.toolName) return button;
  return { ...button, value: JSON.stringify(short) };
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
