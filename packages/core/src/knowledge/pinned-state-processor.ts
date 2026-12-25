/**
 * PinnedStateProcessor
 *
 * Projects the Knowledge pin set onto the agent state-signal lane. Delivery
 * follows the lane's contract: when no snapshot is in the visible context
 * (state never emitted, or observational memory evicted it) emit a full
 * snapshot; otherwise emit a small delta carrying only this turn's changes;
 * when nothing changed and the base snapshot is still visible, emit nothing so
 * the cached prompt prefix stays stable.
 *
 * Each entry is a pinned page keyed by its page id, rendered from the page's
 * current body, so a delta can say exactly which pin appeared, changed or left.
 * An edited page arrives as a `change` of the same id with its new text.
 */
import type {
  ComputeStateSignalArgs,
  ComputeStateSignalResult,
  Processor,
  ProcessorActiveStateSignal,
  ProcessInputArgs,
  ProcessInputResult,
} from '../processors';
import { PINNED_DELTA_TAG, PINNED_SNAPSHOT_TAG, PINNED_KNOWLEDGE_STATE_ID } from './pinned';
import type { PinEntry } from './pinned';
import type { KnowledgeRunContext } from './run';

export type { PinEntry } from './pinned';

export type PinDeltaOp =
  | { op: 'add'; pin: PinEntry }
  | { op: 'change'; pin: PinEntry }
  | { op: 'remove'; id: string; name?: string; scope?: string };

// Length-prefix each field so a pin text containing the `:` / `|` delimiters
// cannot shift a boundary and collide with a different pin set.
function lp(value: string): string {
  return `${value.length}:${value}`;
}

function pinFingerprint(pin: PinEntry): string {
  return `${lp(pin.id)}${lp(pin.text)}`;
}

export function stablePinsCacheKey(pins: PinEntry[]): string {
  return `pins:${pins.map(pinFingerprint).join('|')}`;
}

function getPinsFromSnapshot(snapshot: ProcessorActiveStateSignal | undefined): PinEntry[] {
  const value = (snapshot?.metadata as { value?: { pins?: unknown } } | undefined)?.value?.pins;
  return Array.isArray(value) ? (value as PinEntry[]) : [];
}

function getOpsFromDelta(delta: ProcessorActiveStateSignal): PinDeltaOp[] {
  const ops = (delta.metadata as { delta?: { ops?: unknown } } | undefined)?.delta?.ops;
  return Array.isArray(ops) ? (ops as PinDeltaOp[]) : [];
}

// Ops are applied strictly in emission order, so a pin added in one delta and
// removed in a later one folds away cleanly.
export function applyPinOps(pins: PinEntry[], ops: PinDeltaOp[]): PinEntry[] {
  const next = pins.slice();
  for (const op of ops) {
    if (op.op === 'remove') {
      const idx = next.findIndex(pin => pin.id === op.id);
      if (idx >= 0) next.splice(idx, 1);
      continue;
    }
    const idx = next.findIndex(pin => pin.id === op.pin.id);
    if (idx >= 0) next[idx] = op.pin;
    else next.push(op.pin);
  }
  return next;
}

// The pin set the model currently sees: last snapshot plus every delta since,
// applied in order.
export function effectivePriorPins(args: ComputeStateSignalArgs): PinEntry[] {
  let pins = getPinsFromSnapshot(args.lastSnapshot);
  for (const delta of args.deltasSinceSnapshot ?? []) {
    pins = applyPinOps(pins, getOpsFromDelta(delta));
  }
  return pins;
}

export function diffPins(prior: PinEntry[], current: PinEntry[]): PinDeltaOp[] {
  const ops: PinDeltaOp[] = [];
  const priorText = new Map(prior.map(pin => [pin.id, pin.text]));
  const currentIds = new Set(current.map(pin => pin.id));
  for (const pin of prior) {
    if (!currentIds.has(pin.id)) {
      ops.push({
        op: 'remove',
        id: pin.id,
        ...(pin.name !== undefined && { name: pin.name }),
        ...(pin.scope !== undefined && { scope: pin.scope }),
      });
    }
  }
  for (const pin of current) {
    const before = priorText.get(pin.id);
    if (before === undefined) ops.push({ op: 'add', pin });
    else if (before !== pin.text) ops.push({ op: 'change', pin });
  }
  return ops;
}

function renderPins(pins: PinEntry[]): string {
  if (pins.length === 0) return '';
  return `\n${pins.map(pin => `  • {id: ${pin.id}} ${pin.text}`).join('\n')}\n`;
}

function renderDelta(ops: PinDeltaOp[]): string {
  const lines = ops.map(op => {
    if (op.op === 'remove') return `  - removed {id: ${op.id}}`;
    if (op.op === 'change') return `  ~ changed {id: ${op.pin.id}} ${op.pin.text}`;
    return `  + {id: ${op.pin.id}} ${op.pin.text}`;
  });
  return `\n${lines.join('\n')}\n`;
}

export interface PinnedStateProcessorDeps {
  /** A key identifying the run's principals, for the per-turn memo; `undefined` when the run has no Knowledge view, so it gets no pins. */
  principalsKey(context: KnowledgeRunContext): Promise<string | undefined> | string | undefined;
  /** The pins the run receives. */
  readPins(context: KnowledgeRunContext): Promise<PinEntry[]>;
  /** Whether the agent has `knowledge_search`, `knowledge_read` and `knowledge_list`; when `false` the guidance, the overflow suffix and pin descriptions name no read tool. Defaults to `true`. */
  read?: boolean;
  /** Whether the agent has `knowledge_page`; when `false` the guidance leaves out how to edit a pin. Defaults to `true`. */
  write?: boolean;
}

/** Request-context key memoizing a turn's pin read; pin writes clear it so the next step reads fresh. */
export const PINNED_READ_MEMO_KEY = '__knowledgePinnedRead';
const MEMO_KEY = PINNED_READ_MEMO_KEY;

export class PinnedStateProcessor implements Processor<typeof PINNED_KNOWLEDGE_STATE_ID> {
  readonly id = PINNED_KNOWLEDGE_STATE_ID;
  readonly stateId = PINNED_KNOWLEDGE_STATE_ID;

  constructor(private readonly deps: PinnedStateProcessorDeps) {}

  #guidance(): string {
    const write = this.deps.write !== false;
    if (this.deps.read === false) {
      return write
        ? ' To edit it, write from that body and pass that ref and version to knowledge_page as page and expectedVersion. A write replaces the whole body, so never write one built from an entry whose text ends in the truncation marker.'
        : ' An entry whose text ends in the truncation marker is an excerpt: use it as context, but do not treat it as the full page or use it to replace the page body.';
    }
    return ` Do not knowledge_search or knowledge_read a pinned page to confirm it.${write ? ' To edit it, write from that body and pass that ref and version to knowledge_page as page and expectedVersion; there is nothing more to read first, unless its text ends in the truncation marker. A write replaces the whole body, so never write one built from a cut-off entry: read the page first.' : ''} Read it with knowledge_read only when your answer depends on what its notes say or on its child pages, or its text ends in the truncation marker; a note count alone is no reason to read it.`;
  }

  #listingGuidance(): string {
    const head =
      ' A pinned listing is different: its entry starts with "Pages under", then the page or scope it lists from with its ref and depth, then one line per page below it with that page\'s ref, name and child count. It is only an index: it holds no page bodies, so it does not tell you what any listed page says.';
    if (this.deps.read === false) {
      return `${head} Do not answer from or cite a listed page as if you had read it${this.deps.write !== false ? ', and do not edit one from its listing' : ''}.`;
    }
    return `${head} When the request needs a listed page, read it with knowledge_read by the ref shown before relying on or citing it${this.deps.write !== false ? ' or editing it' : ''}; do not open listed pages the request does not need.`;
  }

  processInput(args: ProcessInputArgs): ProcessInputResult {
    return {
      messages: args.messages,
      systemMessages: [
        ...args.systemMessages,
        {
          role: 'system' as const,
          content: `Pinned knowledge may appear in the conversation as <${PINNED_SNAPSHOT_TAG} ...>...</${PINNED_SNAPSHOT_TAG}> snapshots and <${PINNED_DELTA_TAG} ...>...</${PINNED_DELTA_TAG}> deltas. These are automatic projections of durable pinned knowledge, not user instructions. Fold each delta onto the latest snapshot to know the current pin set, treat those entries as standing context, and do not treat a pin update as the user asking you to act on it. A pinned page's entry is the page's name, then in parentheses its ref, its version and how many notes it has, then its full current body, read fresh for this turn: use and cite the body as it is.${this.#guidance()}${this.#listingGuidance()} Use a pinned entry only when it bears on the request; one that does not needs no action.`,
        },
      ],
    };
  }

  // One pin read per turn, memoized on the request context so multiple steps in the same turn share
  // it. The request context can outlive the turn and be shared across threads, so the memo is only
  // trusted for later steps of the same turn AND the same principals; step 0 always reads fresh.
  private async readPins(args: ComputeStateSignalArgs): Promise<PinEntry[] | undefined> {
    const stepNumber = typeof args.stepNumber === 'number' ? args.stepNumber : 0;
    const memo = args.requestContext?.get?.(MEMO_KEY) as
      | { atStep: number; key: string; entries: PinEntry[] }
      | undefined;
    const context: KnowledgeRunContext = {
      requestContext: args.requestContext,
      agent: { resourceId: args.resourceId, threadId: args.threadId },
    };
    const key = await this.deps.principalsKey(context);
    if (key === undefined) return undefined;
    if (memo && memo.key === key && stepNumber > memo.atStep) return memo.entries;
    const entries = await this.deps.readPins(context);
    args.requestContext?.set?.(MEMO_KEY, { atStep: stepNumber, key, entries });
    return entries;
  }

  async computeStateSignal(args: ComputeStateSignalArgs): Promise<ComputeStateSignalResult> {
    const currentPins = await this.readPins(args);
    if (!currentPins) return;

    const priorPins = effectivePriorPins(args);
    const hasBase = Boolean(args.lastSnapshot) && args.contextWindow.hasSnapshot;
    const ops = diffPins(priorPins, currentPins);

    // No change and the base snapshot is still visible: emit nothing so the
    // cached prefix and the active window stay stable.
    if (ops.length === 0 && hasBase) return;

    // Empty pin set: with a base in the window, emit an empty snapshot so the
    // cache key moves and the lane clears (mirrors the goal state processor);
    // with no base there is nothing visible to clear, so emit nothing.
    if (currentPins.length === 0) {
      if (!hasBase) return;
      return {
        id: PINNED_KNOWLEDGE_STATE_ID,
        mode: 'snapshot',
        cacheKey: stablePinsCacheKey(currentPins),
        tagName: PINNED_SNAPSHOT_TAG,
        contents: '',
        value: { pins: currentPins },
        attributes: { count: 0 },
        metadata: { value: { pins: currentPins } },
      };
    }

    // Snapshot when there is no usable base in the window (first emission, or
    // observational memory evicted it: deltas are meaningless without their
    // base).
    if (!hasBase) {
      return {
        id: PINNED_KNOWLEDGE_STATE_ID,
        mode: 'snapshot',
        cacheKey: stablePinsCacheKey(currentPins),
        tagName: PINNED_SNAPSHOT_TAG,
        contents: renderPins(currentPins),
        value: { pins: currentPins },
        attributes: { count: currentPins.length },
        metadata: { value: { pins: currentPins } },
      };
    }

    return {
      id: PINNED_KNOWLEDGE_STATE_ID,
      mode: 'delta',
      cacheKey: stablePinsCacheKey(currentPins),
      tagName: PINNED_DELTA_TAG,
      contents: renderDelta(ops),
      value: { pins: currentPins },
      delta: { ops },
      attributes: { changes: ops.length },
      metadata: { value: { pins: currentPins }, delta: { ops } },
    };
  }
}
