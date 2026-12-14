import type { ComponentProps } from 'react';
import { use, useId, useMemo, useRef } from 'react';

import { ChatShellComposerInputContext } from '../ChatShell/chat-shell-context';
import { ScrollArea } from '../ScrollArea';
import { attachComposerEngagement, claimComposerPress, COMPOSER_FIT_EVENT } from './composer-engagement';
import { observeComposerStatus } from './composer-status-presence';
import { textFieldAutofillProps } from '@/ds/primitives/password-manager-autofill';
import { useIsomorphicLayoutEffect } from '@/hooks/use-isomorphic-layout-effect';
import { mergeRefs } from '@/lib/merge-refs';
import { cn } from '@/lib/utils';

import './composer.css';
import './composer-line.css';
import './composer-ring.css';
import './composer-sending.css';
import './composer-status.css';

export type ComposerProps = ComponentProps<'form'>;

export interface ComposerInputProps extends ComponentProps<'textarea'> {
  variant?: 'inline' | 'textarea';
  maxHeight?: string;
  /**
   * A message the user is likely to send next. It stands in for the placeholder while the draft is empty, and Tab
   * hands it to `onAcceptSuggestion` to fill the draft. It is never sent on its own.
   */
  suggestion?: string;
  onAcceptSuggestion?: (text: string) => void;
}

/**
 * One line while the placeholder or draft fits beside the actions, then opens a row above them for the
 * input. Focus keeps the line but shows its hidden details, which can leave the text too little room.
 * Positioned so an overlay `ComposerHeader` can anchor to its top edge.
 */
export function Composer({ ref, className, onPointerDownCapture, ...props }: ComposerProps) {
  const rootRef = useMemo(() => mergeRefs(ref, attachComposerEngagement), [ref]);
  return (
    <form
      ref={rootRef}
      data-slot="composer"
      className={cn('relative', className)}
      onPointerDownCapture={event => {
        onPointerDownCapture?.(event);
        claimComposerPress(event);
      }}
      {...props}
    />
  );
}

export interface ComposerBoxProps extends ComponentProps<'div'> {
  sendingPulseKey?: number;
}

export function ComposerBox({ children, className, sendingPulseKey = 0, ...props }: ComposerBoxProps) {
  return (
    <div
      data-slot="composer-box"
      className={cn(
        // Content sits on the bottom edge, so the action row stays put while the box grows or shrinks above it.
        'composer-box @container relative mx-auto mt-auto flex w-full max-w-3xl flex-col justify-end overflow-hidden rounded-(--composer-radius)',
        className,
      )}
      {...props}
    >
      <ComposerSendingPulse pulseKey={sendingPulseKey} />
      <div data-slot="composer-box-content" className="relative z-10">
        {children}
      </div>
    </div>
  );
}

export type ComposerTone = 'default' | 'green' | 'purple' | 'orange';

export interface ComposerRingProps extends ComponentProps<'div'> {
  busy?: boolean;
}

export function ComposerRing({ busy = false, className, children, ...props }: ComposerRingProps) {
  return (
    <div
      data-slot="composer-ring"
      data-busy={busy ? 'true' : 'false'}
      className={cn('composer-ring relative mx-auto w-full max-w-3xl rounded-(--composer-radius)', className)}
      {...props}
    >
      <span aria-hidden="true" className="composer-ring-drift">
        <span className="composer-ring-drift-haze">
          <span />
          <span />
          <span />
        </span>
        <span className="composer-ring-drift-rim">
          <span />
          <span />
          <span />
        </span>
      </span>
      {children}
    </div>
  );
}

/**
 * The draft's attachments, in one row 12px apart and 8px in from the box's edge. Wrap it in a horizontal
 * `ScrollArea` when the row can outgrow the composer.
 */
export function ComposerAttachments({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      role="region"
      data-slot="composer-attachments"
      className={cn('flex w-full items-center gap-3 p-2', className)}
      {...props}
    />
  );
}

export function ComposerInput({
  ref,
  className,
  variant = 'inline',
  maxHeight,
  autoComplete,
  placeholder,
  suggestion,
  onAcceptSuggestion,
  onKeyDown,
  ...props
}: ComposerInputProps) {
  const shellInputRef = use(ChatShellComposerInputContext);
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = useMemo(() => mergeRefs(ref, shellInputRef, ownRef), [ref, shellInputRef]);
  const suggestionHintId = useId();
  // Offered only over an empty draft, the one Tab fills; even a space hides it.
  const draftEmpty = props.value === undefined || props.value === '';
  const shownSuggestion =
    suggestion && onAcceptSuggestion && draftEmpty && !props.disabled && !props.readOnly ? suggestion : undefined;
  const shownPlaceholder = shownSuggestion ?? placeholder;
  // A controlled value set from outside, such as the reset after Send, fires no `input` event; nor does a new placeholder.
  useIsomorphicLayoutEffect(() => {
    ownRef.current?.dispatchEvent(new Event(COMPOSER_FIT_EVENT, { bubbles: true }));
  }, [props.value, shownPlaceholder]);
  return (
    <ScrollArea maxHeight={maxHeight ?? (variant === 'textarea' ? '16rem' : '13rem')}>
      <textarea
        ref={inputRef}
        data-slot="composer-input"
        data-variant={variant}
        className={cn(
          'field-sizing-content w-full resize-none overflow-hidden bg-transparent px-3 pt-3 pb-2 text-body-sm zoom-safe-text text-muted-foreground outline-hidden placeholder:text-placeholder focus:outline-hidden disabled:cursor-not-allowed disabled:opacity-50',
          variant === 'textarea' ? 'min-h-28' : 'min-h-10',
          className,
        )}
        // A blank placeholder keeps `:placeholder-shown`, which the one-line layout reads as "no draft".
        placeholder={shownPlaceholder || ' '}
        {...props}
        aria-describedby={
          shownSuggestion
            ? [props['aria-describedby'], suggestionHintId].filter(Boolean).join(' ')
            : props['aria-describedby']
        }
        onKeyDown={event => {
          onKeyDown?.(event);
          if (!shownSuggestion || event.defaultPrevented || event.key !== 'Tab') return;
          if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
          // Tab only fills an empty draft; with text in it, or mid IME composition, Tab keeps its usual meaning.
          if (event.nativeEvent.isComposing || event.currentTarget.value !== '') return;
          event.preventDefault();
          onAcceptSuggestion?.(shownSuggestion);
        }}
        {...textFieldAutofillProps(autoComplete)}
      />
      {shownSuggestion && (
        <span id={suggestionHintId} className="sr-only">
          Suggested message: {shownSuggestion}. Press Tab to use it.
        </span>
      )}
    </ScrollArea>
  );
}

export function ComposerActions({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      role="region"
      data-slot="composer-actions"
      className={cn(
        'flex w-full flex-wrap items-end justify-between gap-2 px-(--composer-inset) pb-(--composer-inset)',
        className,
      )}
      {...props}
    />
  );
}

/** Leading actions, such as attaching files. */
export function ComposerActionsStart({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="composer-actions-start"
      className={cn('flex min-w-0 shrink-0 items-center gap-1.5', className)}
      {...props}
    />
  );
}

/** Trailing actions: model, voice, and the primary Send action last. Right-aligned; labels truncate instead of wrapping. */
export function ComposerActionsEnd({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="composer-actions-end"
      className={cn('flex min-w-0 flex-[1_1_0] items-center justify-end gap-1.5', className)}
      {...props}
    />
  );
}

/** Actions an idle one-line composer hides, shown once it is focused or open, such as model settings. */
export function ComposerActionsDetail({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="composer-actions-detail" className={cn('contents', className)} {...props} />;
}

/**
 * Session status footer below the composer, outside the input box. Holds one control's height while
 * it has something to show and gives the row back when it doesn't. Opening the composer never
 * changes it, so the composer's bottom edge stays put.
 */
export function ComposerStatus({ ref, className, ...props }: ComponentProps<'div'>) {
  const statusRef = useMemo(() => mergeRefs(ref, observeComposerStatus), [ref]);
  return (
    <div
      ref={statusRef}
      data-slot="composer-status"
      className={cn(
        'mx-auto flex min-h-control-sm w-full max-w-3xl min-w-0 items-center gap-3 px-3 text-caption text-muted-foreground',
        className,
      )}
      {...props}
    />
  );
}

/** Who and what the session is doing, such as who is steering it. Truncates before the end group. */
export function ComposerStatusStart({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="composer-status-start"
      className={cn('flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1', className)}
      {...props}
    />
  );
}

/** Runtime readings, such as token rate and memory budgets. Stays right-aligned when alone. */
export function ComposerStatusEnd({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="composer-status-end"
      className={cn('ml-auto flex shrink-0 items-center gap-3', className)}
      {...props}
    />
  );
}

const ComposerGradientColumn = ({ className }: { className?: string }) => (
  <div className={cn('flex size-full flex-col -space-y-3', className)}>
    <div className="w-full flex-1 bg-brand-green blur-xl" />
    <div className="w-full flex-1 bg-product-observability blur-xl" />
    <div className="w-full flex-1 bg-brand-green blur-xl" />
    <div className="w-full flex-1 bg-product-observability blur-xl" />
  </div>
);

const ComposerSendingPulse = ({ pulseKey }: { pulseKey: number }) => {
  if (pulseKey === 0) return null;

  return (
    <div
      key={pulseKey}
      aria-hidden="true"
      data-slot="composer-sending-pulse"
      className="composer-sending pointer-events-none absolute top-0 left-[-10%] z-0 flex h-10 w-[120%] transform-gpu"
    >
      <ComposerGradientColumn />
      <ComposerGradientColumn className="-translate-y-2" />
      <ComposerGradientColumn />
    </div>
  );
};

export interface ComposerToneLabelProps extends ComponentProps<'span'> {
  tone: ComposerTone;
}

/** A mode's name in its tone, with the mode's icon before it when one is given. */
export function ComposerToneLabel({ tone, className, ...props }: ComposerToneLabelProps) {
  return (
    <span
      data-composer-tone={tone}
      className={cn('composer-tone-label inline-flex items-center gap-1.5', className)}
      {...props}
    />
  );
}
