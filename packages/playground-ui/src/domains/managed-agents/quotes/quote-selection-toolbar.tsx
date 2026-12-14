import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import { useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';

import type { NewChatAnnotation } from '@/ds/components/ai/annotations/chat-annotations';
import { useAnnotationSelection } from '@/ds/components/ai/annotations/use-annotation-selection';
import { Button } from '@/ds/components/Button';
import { CopyIcon, CopyLabel, copyLabels } from '@/ds/components/CopyButton';
import { IconOpenQuote1 } from '@/ds/icons/central/IconOpenQuote1';
import { FLOATING_POSITION_METHOD } from '@/ds/primitives/floating';
import { usePortalContainer } from '@/ds/primitives/portal-container';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { cn } from '@/lib/utils';

export interface QuoteSelectionToolbarProps {
  containerRef: RefObject<HTMLElement | null>;
  onQuote: (quote: NewChatAnnotation) => void;
}

/** Long enough to see the checkmark and "Copied" before the toolbar goes, as a copy menu item does. */
const CLOSE_AFTER_COPY_MS = 1000;
const COPY_LABELS = copyLabels('selection');

function isSameRange(range: Range, selection: Selection | null): boolean {
  if (!selection || selection.rangeCount !== 1) return false;
  const current = selection.getRangeAt(0);
  return (
    current.compareBoundaryPoints(Range.START_TO_START, range) === 0 &&
    current.compareBoundaryPoints(Range.END_TO_END, range) === 0
  );
}

const hasModifier = (event: KeyboardEvent | ReactKeyboardEvent) => event.altKey || event.ctrlKey || event.metaKey;

/** Over text selected in the transcript: Add to chat quotes it in the composer, Copy puts it on the clipboard. */
export function QuoteSelectionToolbar({ containerRef, onQuote }: QuoteSelectionToolbarProps) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const { open, selection, dismiss } = useAnnotationSelection(containerRef, toolbarRef);
  const portalContainer = usePortalContainer();
  const addRef = useRef<HTMLElement>(null);
  const actionsRef = useRef<PopoverPrimitive.Root.Actions>(null);
  const originRef = useRef<HTMLElement>(undefined);
  const { status: copyStatus, copyToClipboard } = useCopyToClipboard({ label: 'selection' });

  useEffect(() => {
    if (!open) return;
    // Focus sits on the scroller around the transcript, outside anything this component renders.
    const onKeyDown = (event: KeyboardEvent) => {
      const add = addRef.current;
      const transcript = containerRef.current;
      const { target } = event;
      if (!add || !transcript || hasModifier(event)) return;
      const holdsTranscript = target instanceof HTMLElement && target !== document.body && target.contains(transcript);
      if (event.key !== 'Tab' || event.shiftKey || !holdsTranscript) return;
      add.focus();
      if (document.activeElement !== add) {
        actionsRef.current?.close();
        return;
      }
      event.preventDefault();
      originRef.current = target;
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      originRef.current = undefined;
    };
  }, [open, containerRef]);

  // Tab moves between the two actions; past either end, focus goes back to the scroller it came from,
  // because without a trigger Base UI cannot route it out of the toolbar.
  const returnFocus = (event: ReactKeyboardEvent, position: 'first' | 'last') => {
    const origin = originRef.current;
    if (!origin || hasModifier(event)) return;
    if (event.key !== 'Tab' && event.key !== 'Escape') return;
    if (event.key === 'Tab') {
      const staysInside = position === 'first' ? !event.shiftKey : event.shiftKey;
      if (staysInside) return;
      event.preventDefault();
      actionsRef.current?.close();
    }
    origin.focus();
  };

  // Cleared first: the consumer usually focuses its composer next, and that must keep its caret.
  const finish = () => {
    document.getSelection()?.removeAllRanges();
    dismiss();
  };

  const addToChat = () => {
    if (!selection) return;
    finish();
    onQuote({ text: selection.text, source: selection.source });
  };

  const copy = async () => {
    if (!selection) return;
    // Read before closing: closing clears it. Copy hands focus to nothing else, so it goes back where it came from.
    const origin = originRef.current;
    const domSelection = document.getSelection();
    const copiedRange = domSelection?.rangeCount ? domSelection.getRangeAt(0).cloneRange() : undefined;
    // The toolbar stays long enough to show the copy, then closes. A failed copy keeps it open to say so.
    if (!(await copyToClipboard(selection.text))) return;
    setTimeout(() => {
      // Moved on (typing in the composer, say): close without touching their focus or caret.
      const active = document.activeElement;
      if (active && active !== document.body && !toolbarRef.current?.contains(active)) return dismiss();
      // Selected something else meanwhile, even the same words elsewhere: that's a new toolbar, not this one.
      if (!copiedRange || !isSameRange(copiedRange, document.getSelection())) return;
      finish();
      origin?.focus();
    }, CLOSE_AFTER_COPY_MS);
  };

  return (
    <PopoverPrimitive.Root
      actionsRef={actionsRef}
      open={open}
      onOpenChange={next => {
        if (!next) dismiss();
      }}
    >
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Positioner
          anchor={selection?.anchor}
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={8}
          positionMethod={FLOATING_POSITION_METHOD}
          className="z-50 outline-none data-[anchor-hidden]:invisible"
        >
          <PopoverPrimitive.Popup
            ref={toolbarRef}
            role="toolbar"
            aria-label="Selected text"
            initialFocus={false}
            finalFocus={false}
            // A press here must not collapse the selection it acts on.
            onMouseDown={event => event.preventDefault()}
            data-slot="quote-selection-toolbar"
            className={cn(
              'flex origin-(--transform-origin) items-center gap-0.5 rounded-full p-1 focus-visible:outline-hidden',
              overlaySurfaceStyle,
              'motion-safe:data-[closed]:animate-out motion-safe:data-[closed]:fade-out-0 motion-safe:data-[closed]:zoom-out-95',
              'motion-safe:data-[open]:animate-in motion-safe:data-[open]:fade-in-0 motion-safe:data-[open]:zoom-in-95',
            )}
          >
            <Button
              ref={addRef}
              type="button"
              variant="ghost"
              size="sm"
              icon={<IconOpenQuote1 />}
              onClick={addToChat}
              onKeyDown={event => returnFocus(event, 'first')}
            >
              Add to chat
            </Button>
            <span className="h-3.5 w-px bg-border" aria-hidden />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              icon={<CopyIcon status={copyStatus} />}
              onClick={() => void copy()}
              onKeyDown={event => returnFocus(event, 'last')}
            >
              <CopyLabel status={copyStatus} copied={COPY_LABELS.copied} failed={COPY_LABELS.failed}>
                Copy
              </CopyLabel>
            </Button>
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
