import { useState } from 'react';
import type { ReactNode } from 'react';

import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';

/** Stored titles keep 80 characters. Counted as code points, so an emoji is one, not two. */
const MAX_TITLE_LENGTH = 80;

/**
 * Cuts the text where the stored title would pass the limit. Titles are trimmed and runs of
 * whitespace collapsed before they are counted, so whitespace that is dropped is not counted here.
 */
function withinTitleLimit(value: string): string {
  let counted = 0;
  let end = 0;
  let pendingSpace = false;
  for (const character of value) {
    if (/\s/.test(character)) {
      // Leading whitespace is trimmed; a run elsewhere counts as one space, once text follows it.
      pendingSpace = counted > 0;
    } else {
      const needed = pendingSpace ? 2 : 1;
      if (counted + needed > MAX_TITLE_LENGTH) return value.slice(0, end);
      counted += needed;
      pendingSpace = false;
    }
    end += character.length;
  }
  return value;
}

export function RenameSessionDialog({
  name,
  heading = 'Rename session',
  inputLabel = 'Session title',
  description,
  onRename,
  onClose,
}: {
  /** The current name, offered as the starting text. */
  name: string;
  heading?: string;
  inputLabel?: string;
  description?: ReactNode;
  /** Saves the trimmed title; a rejection keeps the dialog open and shows its message. */
  onRename: (title: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const title = draft.trim();

  const save = async () => {
    if (!title || pending) return;
    if (title === name) return onClose();
    setPending(true);
    try {
      await onRename(title);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not save the ${inputLabel.toLowerCase()}`);
    } finally {
      setPending(false);
    }
  };

  const close = () => {
    if (!pending) onClose();
  };

  return (
    <Dialog open onOpenChange={open => !open && close()} pending={pending}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <DialogBody>
          <Input
            autoFocus
            aria-label={inputLabel}
            value={draft}
            disabled={pending}
            onFocus={event => event.target.select()}
            onChange={event => {
              setDraft(withinTitleLimit(event.target.value));
              // The reason shown was for the title just refused, not the one being typed now.
              setError(undefined);
            }}
            onKeyDown={event => {
              // Enter that confirms an input-method candidate is not a save.
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter') void save();
            }}
          />
          {error ? (
            <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
              {error}
            </Txt>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <DialogCancel>Cancel</DialogCancel>
          <DialogAction disabled={!title} onConfirm={() => void save()} loading={pending}>
            Save
          </DialogAction>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
