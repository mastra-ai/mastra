import { z } from 'zod/v4';
import { MessageList } from '../../agent/message-list';
import type { MessageListInput } from '../../agent/message-list';
import type { AgentConversationOutput } from './types';

/**
 * Version of the multi-turn item contract this core reads. Items carry it so a core that
 * doesn't understand a newer contract refuses the item instead of misreading it.
 */
export const EXPERIMENT_TURNS_VERSION = 1;

/** A multi-turn item doesn't match the contract. Deterministic, so never retried. */
export const EXPERIMENT_TURNS_INVALID = 'EXPERIMENT_TURNS_INVALID';
/**
 * A multi-turn item's turns couldn't share a memory thread of their own: the agent has no
 * memory, or the request context sets an empty resource id or names a thread.
 */
export const EXPERIMENT_TURNS_REQUIRE_MEMORY = 'EXPERIMENT_TURNS_REQUIRE_MEMORY';

const versionSchema = z.literal(EXPERIMENT_TURNS_VERSION, {
  error: issue =>
    issue.input === undefined
      ? `version is required; this @mastra/core supports version ${EXPERIMENT_TURNS_VERSION}`
      : `version ${JSON.stringify(issue.input)} is not supported; this @mastra/core supports version ${EXPERIMENT_TURNS_VERSION}`,
});

/**
 * A message object in any format `agent.generate()` reads (AI SDK, Mastra): a role, and a
 * `content` or `parts`, as the agent's message list requires. Checked up front so a malformed
 * later turn fails the item before the first turn runs.
 */
const messageSchema = z
  .looseObject({ role: z.string().min(1) })
  .refine(
    message =>
      ('content' in message && (typeof message.content === 'string' || Boolean(message.content))) ||
      ('parts' in message && Boolean(message.parts)),
  );

/** What the user says on one turn: anything `agent.generate()` accepts as input. */
const turnInputSchema = z.union(
  [z.string().min(1), messageSchema, z.array(z.union([z.string().min(1), messageSchema])).min(1)],
  {
    error:
      'a turn input is a non-empty string, a message (a role, and its content or parts), or a non-empty list of them',
  },
);

/**
 * Why the agent couldn't read a turn input, if it couldn't. The input goes through the message
 * list the agent builds its prompt with, so the check follows every format the agent reads
 * (and its rules, such as the formats a system message may take) instead of restating them.
 */
function unreadableInputReason(input: unknown): string | undefined {
  try {
    new MessageList().add(input as MessageListInput, 'input');
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** One turn of a scripted conversation. */
export const experimentTurnSchema = z.strictObject({ input: turnInputSchema }).superRefine((turn, ctx) => {
  const reason = unreadableInputReason(turn.input);
  if (reason) ctx.addIssue({ code: 'custom', path: ['input'], message: `the agent can't read this input: ${reason}` });
});

/**
 * Input of a multi-turn dataset item for agent targets: the user's side of a conversation,
 * written in advance. Each turn is sent in order on one memory thread, and the agent
 * generates its reply to each.
 *
 * @example
 * ```ts
 * { version: 1, turns: [{ input: 'I want to cancel my order' }, { input: 'It is 4521' }] }
 * ```
 */
export const experimentTurnsInputSchema = z.strictObject({
  version: versionSchema,
  turns: z.array(experimentTurnSchema).min(1, 'a conversation needs at least one turn'),
});

/**
 * Ground truth of a multi-turn dataset item: what each turn's reply should achieve
 * (`turns`, aligned with the input turns by index, `null` for a turn without expectation)
 * and what the conversation as a whole should achieve (`final`).
 *
 * @example
 * ```ts
 * { version: 1, turns: ['Asks for the order number', null], final: 'Order 4521 cancelled' }
 * ```
 */
export const experimentTurnsGroundTruthSchema = z.strictObject({
  version: versionSchema,
  turns: z.array(z.unknown()).optional(),
  final: z.unknown().optional(),
});

/** A whole multi-turn item. A ground truth, when present, must follow the turns contract and match the turns. */
export const experimentTurnsItemSchema = z
  .object({
    input: experimentTurnsInputSchema,
    groundTruth: experimentTurnsGroundTruthSchema.nullish(),
  })
  .superRefine((item, ctx) => {
    const expected = item.groundTruth?.turns;
    if (expected && expected.length !== item.input.turns.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['groundTruth', 'turns'],
        message: `has ${expected.length} entries for ${item.input.turns.length} turns; use null for a turn without expectation`,
      });
    }
  });

export type ExperimentTurn = z.infer<typeof experimentTurnSchema>;
export type ExperimentTurnsInput = z.infer<typeof experimentTurnsInputSchema>;
export type ExperimentTurnsGroundTruth = z.infer<typeof experimentTurnsGroundTruthSchema>;

/**
 * Whether an agent item declares a conversation: an object with `turns` that isn't a message
 * (a message has a `role`, whatever its other fields). {@link parseTurnsItem} then holds the
 * item to the contract, so an envelope with a missing or unsupported version is refused.
 */
export function isTurnsItemInput(input: unknown): boolean {
  return typeof input === 'object' && input !== null && !Array.isArray(input) && 'turns' in input && !('role' in input);
}

/** Validate a multi-turn item, returning a readable reason when it doesn't match the contract. */
export function parseTurnsItem(item: {
  input: unknown;
  groundTruth?: unknown;
}): { success: true; input: ExperimentTurnsInput } | { success: false; message: string } {
  const parsed = experimentTurnsItemSchema.safeParse({ input: item.input, groundTruth: item.groundTruth });
  if (parsed.success) return { success: true, input: parsed.data.input };
  const reasons = parsed.error.issues.map(issue => `${issue.path.map(String).join('.') || 'item'}: ${issue.message}`);
  return { success: false, message: `Invalid multi-turn item. ${reasons.join('; ')}` };
}

/** Whether an experiment output is a multi-turn conversation (`{ version, turns }`). */
export function isConversationOutput(output: unknown): output is AgentConversationOutput {
  return (
    typeof output === 'object' &&
    output !== null &&
    'version' in output &&
    Array.isArray((output as { turns?: unknown }).turns)
  );
}

/** Trace ids of every turn of a conversation output (each turn is its own agent run and trace). */
export function conversationTraceIds(output: unknown): string[] {
  if (!isConversationOutput(output)) return [];
  return output.turns
    .map(turn => turn?.output?.traceId)
    .filter((traceId): traceId is string => typeof traceId === 'string' && traceId.length > 0);
}
