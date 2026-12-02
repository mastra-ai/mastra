import { acceptCompletion, autocompletion } from '@codemirror/autocomplete';
import { Prec } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { useMemo } from 'react';
import type { AriaAttributes } from 'react';
import { useFieldControlAria } from '@/ds/components/Field/field-control-aria';
import { menuItemClass } from '@/ds/primitives/menu-item';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

export type CodemirrorFont = 'body' | 'mono';

function buildChromeTheme(font: CodemirrorFont): Extension {
  return EditorView.theme({
    '&': {
      backgroundColor: 'transparent',
      color: 'var(--foreground)',
      fontSize: 'var(--text-body-sm)',
    },
    '&.cm-editor .cm-scroller': {
      fontFamily: `var(--font-${font})`,
    },
    '.cm-gutters': {
      backgroundColor: 'transparent',
      color: 'var(--placeholder)',
      borderRight: 'none',
    },
    '.cm-content': {
      color: 'var(--foreground)',
      caretColor: 'var(--foreground)',
    },
    '.cm-activeLine': {
      backgroundColor: 'transparent',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      color: 'var(--placeholder)',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'transparent',
      color: 'var(--muted-foreground)',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: 'var(--foreground)',
    },
    '&.cm-focused .cm-selectionBackground, & .cm-line::selection, & .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection':
      {
        background: 'var(--info-edge) !important',
      },
    // `revert-layer` steps CodeMirror's own popup styles aside, so the DropdownMenu classes from
    // `completionMenu` apply: CodeMirror injects unlayered CSS, which outranks every Tailwind layer.
    '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete': {
      border: 'revert-layer',
      backgroundColor: 'revert-layer',
    },
    '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul': {
      fontFamily: 'revert-layer',
      minWidth: 'revert-layer',
      maxHeight: 'var(--spacing-dropdown)',
    },
    '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > li': {
      padding: 'revert-layer',
      lineHeight: 'revert-layer',
    },
    '&.cm-editor .cm-tooltip-autocomplete ul li[aria-selected]': {
      background: 'revert-layer',
      color: 'revert-layer',
    },
    '.cm-completionLabel': {
      minWidth: '0',
    },
    '.cm-completionDetail': {
      color: 'var(--muted-foreground)',
      fontSize: 'var(--text-caption)',
      fontStyle: 'normal',
      marginLeft: 'auto',
      paddingLeft: 'calc(var(--spacing) * 4)',
    },
    // DS menus don't mark matched letters, so neither does this one.
    '.cm-completionMatchedText': {
      textDecoration: 'none',
    },
    '.cm-completionInfo': {
      backgroundColor: 'var(--background)',
      border: '1px solid var(--border)',
      color: 'var(--muted-foreground)',
      padding: '8px 12px',
    },
    '.cm-line .cm-variable-highlight': {
      color: 'var(--warning-foreground) !important',
      fontWeight: '500',
    },
  });
}

/** CodeMirror's suggestion popup drawn as a DropdownMenu: the same surface, rows and keyboard highlight. */
const completionMenu = autocompletion({
  icons: false,
  tooltipClass: () =>
    cn(overlaySurfaceStyle, 'overflow-hidden rounded-xl p-1 font-body text-menu text-muted-foreground'),
  // CodeMirror marks the highlighted row with `aria-selected`, where Base UI menus use `data-highlighted`.
  optionClass: () =>
    cn(
      menuItemClass,
      'aria-selected:bg-fill aria-selected:text-foreground aria-selected:[--control-icon:var(--control-icon-hover)]',
    ),
});

// Tab takes the highlighted suggestion, as in VS Code and a shell. With no menu open it still indents.
const tabAccepts = Prec.highest(keymap.of([{ key: 'Tab', run: acceptCompletion }]));

const chromeThemes: Record<CodemirrorFont, Extension> = {
  body: [buildChromeTheme('body'), completionMenu, tabAccepts],
  mono: [buildChromeTheme('mono'), completionMenu, tabAccepts],
};

export const codemirrorChrome = (font: CodemirrorFont) => chromeThemes[font];

export const editorFocusExtensions: Extension[] = [
  Prec.highest(EditorView.editorAttributes.of({ style: 'outline: none' })),
  Prec.highest(
    EditorView.theme({
      '&': { outline: 'none' },
      '&.cm-focused': { outline: 'none' },
      '.cm-scroller': { outline: 'none' },
      '.cm-content': { outline: 'none' },
      '.cm-content:focus': { outline: 'none' },
    }),
  ),
];

export const inlineFieldTheme = EditorView.theme({
  '.cm-content': { padding: '0', minHeight: '3lh' },
  '.cm-line': { padding: '0' },
});

type CodemirrorFieldAriaProps = {
  id?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: AriaAttributes['aria-invalid'];
  'aria-required'?: AriaAttributes['aria-required'];
};

type ContentAttributes = {
  'aria-label': string;
  class: string;
  id?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: string;
  'aria-required'?: string;
};

export function useCodemirrorFieldAttributes(props: CodemirrorFieldAriaProps, fallbackLabel: string) {
  const fieldAria = useFieldControlAria({ 'aria-label': props['aria-label'] }, { supportsRequired: true });
  const ariaLabel = props['aria-label'] ?? fallbackLabel;
  const controlId = props.id ?? fieldAria.id;
  const ariaLabelledBy = props['aria-labelledby'] ?? fieldAria['aria-labelledby'];
  const ariaDescribedBy = props['aria-describedby'] ?? fieldAria['aria-describedby'];
  const ariaInvalid = props['aria-invalid'] ?? fieldAria['aria-invalid'];
  const ariaRequired = props['aria-required'] ?? fieldAria['aria-required'];

  const contentAttributes = useMemo(() => {
    const attributes: ContentAttributes = { 'aria-label': ariaLabel, class: 'zoom-safe-text' };
    if (controlId) attributes.id = controlId;
    if (ariaLabelledBy) attributes['aria-labelledby'] = ariaLabelledBy;
    if (ariaDescribedBy) attributes['aria-describedby'] = ariaDescribedBy;
    if (ariaInvalid !== undefined) attributes['aria-invalid'] = String(ariaInvalid);
    if (ariaRequired !== undefined) attributes['aria-required'] = String(ariaRequired);
    return EditorView.contentAttributes.of(attributes);
  }, [ariaLabel, controlId, ariaLabelledBy, ariaDescribedBy, ariaInvalid, ariaRequired]);

  return { ariaLabel, contentAttributes };
}
