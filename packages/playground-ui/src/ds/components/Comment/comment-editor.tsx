import { useState } from 'react';
import type { KeyboardEvent } from 'react';

import { Button } from '@/ds/components/Button';
import { Field, FieldError } from '@/ds/components/Field';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { TextareaControl } from '@/ds/primitives/textarea-control';
import { cn } from '@/lib/utils';

export interface CommentEditorProps {
  initialBody: string;
  /** Handed the trimmed draft. Closing is the caller's call, so a save that failed keeps what was typed. */
  onSave: (body: string) => void;
  onClose: () => void;
  /** The caller's save in flight: the box locks until it settles. */
  isPending?: boolean;
  /** Why the caller's last save failed. */
  error?: string;
  'aria-label'?: string;
  className?: string;
}

/** Owns the draft only; whether a save landed is the caller's mutation to report. */
export function CommentEditor({
  initialBody,
  onSave,
  onClose,
  isPending = false,
  error,
  'aria-label': ariaLabel = 'Edit comment',
  className,
}: CommentEditorProps) {
  const [draft, setDraft] = useState(initialBody);
  const body = draft.trim();
  const canSave = body.length > 0 && !isPending;

  const save = () => {
    if (!canSave) return;
    if (body === initialBody) {
      onClose();
      return;
    }
    onSave(body);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // An IME commit fires Enter mid-composition; acting on it would save half a word.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      save();
    }
  };

  return (
    <Field invalid={Boolean(error)} data-slot="comment-editor" className={cn('mt-1 flex flex-col gap-1.5', className)}>
      <div className="relative">
        <TextareaControl
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          readOnly={isPending}
          aria-label={ariaLabel}
          rows={2}
          // The bottom padding is room for the actions overlaid below: one sm button plus 8px.
          className="block field-sizing-content max-h-40 w-full resize-none overflow-y-auto rounded-lg bg-field px-2 pt-1.5 pb-[calc(var(--spacing-control-sm)+--spacing(2))] text-caption zoom-safe-text text-foreground shadow-input outline-none focus-visible:[--surface-rim:var(--field-rim-focus)]"
        />
        <div className="absolute inset-x-px bottom-px flex items-center justify-end gap-1 rounded-b-lg bg-field px-1.5 pt-1 pb-1.5">
          <Button
            icon={<IconCrossMedium />}
            type="button"
            variant="ghost"
            size="sm"
            disabled={isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            icon={<IconCheckmark2Medium />}
            type="button"
            size="sm"
            disabled={!canSave}
            onClick={save}
            loading={isPending}
          >
            Save
          </Button>
        </div>
      </div>
      <FieldError>{error}</FieldError>
    </Field>
  );
}
