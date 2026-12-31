import { useSyncExternalStore } from 'react';
import type { MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { editLinkAtCaret, hiddenLinkAt } from './extensions/links';
import type { EditorTooltip } from './extensions/selection-toolbar';
import { Button } from '@/ds/components/Button/Button';
import { ShortcutHint } from '@/ds/components/Kbd/shortcut-hint';
import { Txt } from '@/ds/components/Txt/Txt';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { useKeyboardShortcutLabel } from '@/hooks/use-keyboard-shortcut-label';
import { cn } from '@/lib/utils';

const keepEditorFocus = (event: MouseEvent) => event.preventDefault();

// Markdown can hold `javascript:` and other schemes; only these open from the card.
const openable = /^(?:https?:\/\/|mailto:)/i;
const shownLength = 48;

function shortUrl(url: string) {
  const bare = url.replace(/^https?:\/\//i, '');
  return bare.length > shownLength ? `${bare.slice(0, shownLength - 1)}…` : bare;
}

/** The URL of the folded link under the caret, with a way to edit it, since the link shows only its text. */
export function LinkCard({ card }: { card: EditorTooltip }) {
  const snapshot = useSyncExternalStore(card.subscribe, card.getSnapshot, () => undefined);
  const editShortcut = useKeyboardShortcutLabel('k');
  const link = snapshot && hiddenLinkAt(snapshot.state, snapshot.state.selection.main.head);
  if (!snapshot || !link) return null;
  const { host, view } = snapshot;

  return createPortal(
    <div className={cn(overlaySurfaceStyle, 'flex max-w-full items-center gap-1 rounded-full py-1 pr-1 pl-3')}>
      {openable.test(link.url) ? (
        <Button
          variant="link"
          size="sm"
          tooltip={link.url}
          tabIndex={-1}
          onMouseDown={keepEditorFocus}
          render={<a href={link.url} target="_blank" rel="noopener noreferrer" />}
        >
          {shortUrl(link.url)}
        </Button>
      ) : (
        <Txt as="span" variant="body-sm" tone="muted">
          {shortUrl(link.url)}
        </Txt>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        tooltip={<ShortcutHint label="Edit link" shortcut={editShortcut} />}
        tabIndex={-1}
        onMouseDown={keepEditorFocus}
        onClick={() => editLinkAtCaret(view)}
      >
        Edit
      </Button>
    </div>,
    host,
  );
}
