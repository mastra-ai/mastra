import { isMacPlatform } from '@/lib/platform';

/**
 * Map of key bindings to handlers.
 *
 * - Combos: `'cmd+k'`, `'ctrl+shift+p'`, `'mod+Home'`.
 * - Timed sequences: `'g$+a'` — press `g`, then `a` within 500ms.
 *   Chain as many steps as needed (`'a$+b$+c'`); the last step has no `$`.
 *   A sequence prefix takes precedence over a plain combo on the same key, and an
 *   unexpected key resets the sequence before being evaluated normally.
 */
export type UseKeydownArgs = {
  [keySet: string]: () => void;
};

export type ParsedKeyCombo = {
  meta: boolean;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
};

export const parseKeyCombo = (combo: string): ParsedKeyCombo => {
  const parsed: ParsedKeyCombo = { meta: false, ctrl: false, shift: false, alt: false, key: '' };

  for (const token of combo.split('+')) {
    switch (token.toLowerCase()) {
      case 'cmd':
      case 'meta':
        parsed.meta = true;
        break;
      case 'ctrl':
      case 'control':
        parsed.ctrl = true;
        break;
      case 'shift':
        parsed.shift = true;
        break;
      case 'alt':
      case 'option':
        parsed.alt = true;
        break;
      case 'mod':
        if (isMacPlatform()) parsed.meta = true;
        else parsed.ctrl = true;
        break;
      default:
        parsed.key = token.toLowerCase();
    }
  }

  return parsed;
};

export type KeyStep = ParsedKeyCombo;

/** A binding is a sequence of steps; a plain combo is a sequence of length 1. */
export type ParsedKeyBinding = KeyStep[];

const SEQUENCE_TIMEOUT_MS = 500;
const SEQUENCE_TOKEN = /^(.+)\$$/;

/**
 * Parses `cmd+k` (single step) or `g$+a` (sequence: `g`, then `a` within 500ms).
 * A `key$` token closes a step; the modifiers before it belong to that step.
 */
export const parseKeyBinding = (binding: string): ParsedKeyBinding => {
  const steps: KeyStep[] = [];
  let tokens: string[] = [];

  for (const token of binding.split('+')) {
    const [, sequenceKey] = SEQUENCE_TOKEN.exec(token) ?? [];
    if (sequenceKey) {
      steps.push(parseKeyCombo([...tokens, sequenceKey].join('+')));
      tokens = [];
    } else {
      tokens.push(token);
    }
  }

  if (tokens.length === 0) {
    throw new Error(`Invalid key binding "${binding}": the last step cannot end with $`);
  }
  steps.push(parseKeyCombo(tokens.join('+')));

  for (const step of steps) {
    if (!step.key) throw new Error(`Invalid key binding "${binding}": every step needs a key`);
  }

  return steps;
};

/**
 * Printable symbols like `?`, `!` or `[` are typed with Shift or AltGr on many layouts,
 * and `event.key` already reflects the resulting character. For those, the modifiers
 * that produce the character are irrelevant unless the binding asks for them explicitly.
 */
const isSymbol = (key: string) => key.length === 1 && !/[a-z0-9]/i.test(key);

/**
 * A character typed with AltGr, or Option on macOS: `[` is Option+5 on a German Mac and
 * AltGr+8 on German Windows, which browsers also report as Ctrl+Alt.
 */
const isTypedWithAltGraph = (event: KeyboardEvent) =>
  event.key.length === 1 &&
  !event.metaKey &&
  (event.getModifierState('AltGraph') || (isMacPlatform() && event.altKey && !event.ctrlKey));

export const matchesCombo = (event: KeyboardEvent, combo: ParsedKeyCombo): boolean => {
  if (event.key.toLowerCase() !== combo.key || event.metaKey !== combo.meta) return false;

  const symbol = isSymbol(combo.key);
  const typedWithAltGraph = symbol && !combo.ctrl && !combo.alt && isTypedWithAltGraph(event);

  return (
    (event.ctrlKey === combo.ctrl || typedWithAltGraph) &&
    (event.altKey === combo.alt || typedWithAltGraph) &&
    (event.shiftKey === combo.shift || (!combo.shift && symbol))
  );
};

const KEYBOARD_CONSUMER_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable=""]',
  '[contenteditable="true" i]',
  '[contenteditable="plaintext-only" i]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[data-radix-popper-content-wrapper]',
].join(', ');

export const isKeyboardConsumer = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest(KEYBOARD_CONSUMER_SELECTOR) !== null;

/**
 * Keys without meta/ctrl/alt (`?`, `g`, `Escape`, arrows…) and characters typed
 * with AltGr belong to the focused field or widget, so they must keep
 * typing/navigating there. Combos like `mod+k` are safe to intercept from anywhere.
 */
const isTypingInConsumer = (event: KeyboardEvent) =>
  event.target !== event.currentTarget &&
  (!(event.metaKey || event.ctrlKey || event.altKey) || isTypedWithAltGraph(event)) &&
  isKeyboardConsumer(event.target);

const modifierCount = (combo: ParsedKeyCombo | undefined) =>
  combo ? Number(combo.meta) + Number(combo.ctrl) + Number(combo.alt) + Number(combo.shift) : 0;

const sameCombo = (a: ParsedKeyCombo, b: ParsedKeyCombo) =>
  a.key === b.key && a.meta === b.meta && a.ctrl === b.ctrl && a.shift === b.shift && a.alt === b.alt;

const hasPrefix = (steps: KeyStep[], prefix: KeyStep[]) =>
  steps.length > prefix.length && prefix.every((step, i) => steps[i] !== undefined && sameCombo(steps[i], step));

const canonicalCombo = (combo: ParsedKeyCombo) =>
  `${combo.meta ? 'meta+' : ''}${combo.ctrl ? 'ctrl+' : ''}${combo.alt ? 'alt+' : ''}${combo.shift ? 'shift+' : ''}${combo.key}`;

/** Stable identity for a binding, so `cmd+k` and `meta+k` shadow each other. */
const canonicalBinding = (steps: KeyStep[]) => steps.map(canonicalCombo).join(' ');

/**
 * A set of bindings registered by one `useKeydown` call. `depth` comes from the
 * nearest `KeyboardScope`; deeper layers shadow shallower ones binding by binding.
 */
export type KeyboardLayer = {
  depth: number;
  bindings: UseKeydownArgs;
  shouldHandle?: (event: KeyboardEvent) => boolean;
  /** When `true`, unmodified keys fire even while focus is in a field or widget. */
  insideFields?: boolean;
  /** When `false`, auto-repeated keydowns from a held key don't fire handlers. */
  repeat?: boolean;
};

type ResolvedBinding = {
  steps: KeyStep[];
  handler: () => void;
  layer: KeyboardLayer;
};

type PendingSequence = {
  /** Steps already matched, as parsed combos (several bindings may share a prefix). */
  matched: KeyStep[];
  candidates: ResolvedBinding[];
  expiresAt: number;
};

export type KeyboardDispatcher = {
  /** Registers a layer and returns its unregister function. */
  register: (layer: KeyboardLayer) => () => void;
  handleKeydown: (event: KeyboardEvent) => void;
  /** Forgets any armed sequence and clears its timer. */
  reset: () => void;
};

/**
 * Owns the layer registry and the single pending-sequence state for one event
 * target. Deeper layers win; on equal depth, the most recently registered wins.
 */
export const createKeyboardDispatcher = (): KeyboardDispatcher => {
  const layers = new Map<KeyboardLayer, number>();
  let nextOrder = 0;
  let pending: PendingSequence | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  const reset = () => {
    pending = undefined;
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };

  const arm = (matched: KeyStep[], candidates: ResolvedBinding[], now: number) => {
    reset();
    pending = { matched, candidates, expiresAt: now + SEQUENCE_TIMEOUT_MS };
    expiryTimer = setTimeout(reset, SEQUENCE_TIMEOUT_MS);
  };

  const resolveBindings = (): ResolvedBinding[] => {
    const ranked = [...layers.entries()].sort(([a, orderA], [b, orderB]) =>
      b.depth !== a.depth ? b.depth - a.depth : orderB - orderA,
    );
    const resolved = new Map<string, ResolvedBinding>();
    for (const [layer] of ranked) {
      for (const [binding, handler] of Object.entries(layer.bindings)) {
        const steps = parseKeyBinding(binding);
        const key = canonicalBinding(steps);
        if (!resolved.has(key)) resolved.set(key, { steps, handler, layer });
      }
    }
    // Deeper layers still win; within a layer depth, a binding that names more modifiers is more
    // specific: `ctrl+alt+[` wins over `[` typed with AltGr.
    return [...resolved.values()].sort(
      (a, b) => b.layer.depth - a.layer.depth || modifierCount(b.steps[0]) - modifierCount(a.steps[0]),
    );
  };

  const accepts = (layer: KeyboardLayer, event: KeyboardEvent) =>
    (layer.insideFields === true || !isTypingInConsumer(event)) && (!layer.shouldHandle || layer.shouldHandle(event));

  const handleKeydown = (event: KeyboardEvent) => {
    // IME boundary events can report 229 while isComposing is false.
    const isImeComposition = event.isComposing || event.keyCode === 229;
    if (event.defaultPrevented || isImeComposition) {
      reset();
      return;
    }

    const bindings = resolveBindings();
    const now = Date.now();

    if (pending) {
      if (now < pending.expiresAt) {
        const stepIndex = pending.matched.length;
        const candidates = bindings.filter(binding =>
          pending?.candidates.some(
            candidate =>
              candidate.layer === binding.layer &&
              canonicalBinding(candidate.steps) === canonicalBinding(binding.steps),
          ),
        );
        for (const { steps, handler, layer } of candidates) {
          const step = steps[stepIndex];
          if (!step || !hasPrefix(steps, pending.matched) || !matchesCombo(event, step)) continue;
          if (!accepts(layer, event)) return;
          event.preventDefault();
          // A held key neither advances nor completes a `repeat: false` sequence.
          if (event.repeat && layer.repeat === false) return;
          if (stepIndex === steps.length - 1) {
            reset();
            handler();
          } else {
            arm([...pending.matched, step], candidates, now);
          }
          return;
        }
      }
      // Expired or unexpected key: reset and evaluate the event normally below.
      reset();
    }

    // Sequence prefixes win over plain combos on the same key.
    const candidates = bindings.filter(({ steps, layer }) => {
      const [first] = steps;
      return steps.length > 1 && first && matchesCombo(event, first) && accepts(layer, event);
    });
    const first = candidates[0]?.steps[0];
    if (first) {
      event.preventDefault();
      arm([first], candidates, now);
      return;
    }

    for (const { steps, handler, layer } of bindings) {
      const [first] = steps;
      if (steps.length === 1 && first && matchesCombo(event, first)) {
        if (!accepts(layer, event)) return;
        event.preventDefault();
        if (event.repeat && layer.repeat === false) return;
        handler();
        return;
      }
    }
  };

  const register = (layer: KeyboardLayer) => {
    layers.set(layer, nextOrder++);
    return () => {
      layers.delete(layer);
      if (pending) {
        pending.candidates = pending.candidates.filter(candidate => candidate.layer !== layer);
        if (pending.candidates.length === 0) reset();
      }
    };
  };

  return { register, handleKeydown, reset };
};
