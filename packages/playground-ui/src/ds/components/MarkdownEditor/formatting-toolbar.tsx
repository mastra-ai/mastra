import type { EditorSelection, EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { Bold, Italic, Strikethrough } from 'lucide-react';
import { useState, useSyncExternalStore } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { currentBlock, lineBlocks } from './extensions/blocks';
import { formattingActions } from './extensions/markdown-commands';
import type { FormattingAction } from './extensions/markdown-commands';
import type { SelectionToolbar } from './extensions/selection-toolbar';
import { TurnIntoList } from './turn-into-list';
import type { ListPlacement } from './turn-into-list';
import { Button, TriggerChevron } from '@/ds/components/Button/Button';
import { ShortcutHint } from '@/ds/components/Kbd/shortcut-hint';
import { IconChainLink3 } from '@/ds/icons/central/IconChainLink3';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { useIsApplePlatform } from '@/hooks/use-keyboard-shortcut-label';
import { cn } from '@/lib/utils';

const icons: Record<FormattingAction['id'], ReactNode> = {
  bold: <Bold />,
  italic: <Italic />,
  strike: <Strikethrough />,
  code: <IconCodeBrackets />,
  link: <IconChainLink3 />,
};

const keepEditorFocus = (event: MouseEvent) => event.preventDefault();

function shortcutFor(action: FormattingAction, isApplePlatform: boolean) {
  const modifier = isApplePlatform ? { label: '⌘', aria: 'Meta' } : { label: 'Ctrl', aria: 'Control' };
  const shift = isApplePlatform ? '⇧' : 'Shift';
  const key = action.key.toUpperCase();
  const label = [modifier.label, ...(action.shift ? [shift] : []), key];
  const aria = [modifier.aria, ...(action.shift ? ['Shift'] : []), key];
  return { label: label.join(' '), aria: aria.join('+') };
}

export function FormattingToolbar({ toolbar }: { toolbar: SelectionToolbar }) {
  const snapshot = useSyncExternalStore(toolbar.subscribe, toolbar.getSnapshot, () => undefined);
  // CodeMirror reuses the tooltip element across selections, so the list belongs to the selection it opened on.
  const [openList, setOpenList] = useState<{ selection: EditorSelection; placement: ListPlacement }>();
  if (!snapshot) return null;
  const { host, view, state } = snapshot;
  const placement = openList?.selection.eq(state.selection) ? openList.placement : undefined;

  return createPortal(
    <div className="relative">
      <FormattingButtons
        view={view}
        state={state}
        turnIntoOpen={placement !== undefined}
        onTurnInto={trigger =>
          setOpenList(
            placement ? undefined : { selection: state.selection, placement: listPlacement(view, host, trigger) },
          )
        }
      />
      {placement && (
        <TurnIntoList view={view} state={state} placement={placement} onDone={() => setOpenList(undefined)} />
      )}
    </div>,
    host,
  );
}

function FormattingButtons({
  view,
  state,
  turnIntoOpen,
  onTurnInto,
}: {
  view: EditorView;
  state: EditorState;
  turnIntoOpen: boolean;
  onTurnInto: (trigger: HTMLElement) => void;
}) {
  const isApplePlatform = useIsApplePlatform();
  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      className={cn(overlaySurfaceStyle, 'flex items-center gap-0.5 rounded-full p-1')}
    >
      <Button
        type="button"
        size="sm"
        variant={turnIntoOpen ? 'subtle' : 'ghost'}
        iconEnd={<TriggerChevron />}
        aria-expanded={turnIntoOpen}
        tooltip="Turn into"
        tabIndex={-1}
        onMouseDown={keepEditorFocus}
        onClick={event => onTurnInto(event.currentTarget)}
      >
        {currentBlock(state)?.label ?? 'Turn into'}
      </Button>
      {formattingActions.map(action => {
        const active = action.isActive(state);
        const shortcut = shortcutFor(action, isApplePlatform);
        return (
          <Button
            key={action.id}
            type="button"
            size="icon-sm"
            variant={active ? 'subtle' : 'ghost'}
            aria-label={action.label}
            aria-pressed={active}
            aria-keyshortcuts={shortcut.aria}
            tooltip={<ShortcutHint label={action.label} shortcut={shortcut.label} />}
            tabIndex={-1}
            onMouseDown={keepEditorFocus}
            onClick={() => action.run(view)}
          >
            {icons[action.id]}
          </Button>
        );
      })}
    </div>
  );
}

const listGap = 4;

/** Opens the list away from the selection: above a toolbar that sits above it when it fits, otherwise below both. */
function listPlacement(view: EditorView, host: HTMLElement, trigger: HTMLElement): ListPlacement {
  const toolbar = host.getBoundingClientRect();
  const { from, to } = view.state.selection.main;
  const selectionTop = view.coordsAtPos(from)?.top ?? toolbar.bottom;
  const selectionBottom = view.coordsAtPos(to)?.bottom ?? toolbar.bottom;
  const listHeight = trigger.offsetHeight * (lineBlocks.length + 1);
  if (toolbar.top < selectionTop && toolbar.top >= listHeight) return { above: true };
  return { above: false, top: Math.max(toolbar.height, selectionBottom - toolbar.top) + listGap };
}
