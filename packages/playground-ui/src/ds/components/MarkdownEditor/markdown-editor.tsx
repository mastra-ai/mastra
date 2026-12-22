import { autocompletion } from '@codemirror/autocomplete';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState, Prec } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import CodeMirror from '@uiw/react-codemirror';
import type { BasicSetupOptions, ReactCodeMirrorRef } from '@uiw/react-codemirror';
import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import { forwardRef, useMemo, useState } from 'react';
import type { HTMLAttributes } from 'react';
import { completionIcon } from './extensions/block-icons';
import { activeLineMarkup, blockMarks } from './extensions/block-marks';
import { fileReferences } from './extensions/file-references';
import { links } from './extensions/links';
import { livePreview } from './extensions/live-preview';
import { formattingKeymap } from './extensions/markdown-commands';
import { proseStyle } from './extensions/prose-style';
import { createLinkCard, createSelectionToolbar } from './extensions/selection-toolbar';
import { slashCommands } from './extensions/slash-commands';
import { slashCue } from './extensions/slash-cue';
import { tabKeys } from './extensions/tab-keys';
import { FormattingToolbar } from './formatting-toolbar';
import { LinkCard } from './link-card';
import { codeLanguages } from '@/ds/components/CodeEditor/code-languages';
import {
  codemirrorChrome,
  editorFocusExtensions,
  inlineFieldTheme,
  useCodemirrorFieldAttributes,
} from '@/ds/components/CodeEditor/codemirror-field';
import { flattenSchemaToVariables } from '@/ds/components/CodeEditor/schema-to-variables';
import { createVariableCompletionSource } from '@/ds/components/CodeEditor/variable-autocomplete-extension';
import { variableHighlight } from '@/ds/components/CodeEditor/variable-highlight-extension';
import { fieldErrorRimWithin, inputSurfaceWithinStyle } from '@/ds/primitives/form-element';
import type { JsonSchema } from '@/lib/json-schema';
import { cn } from '@/lib/utils';

const markdownEditorVariants = cva('relative transition-colors duration-normal ease-out-custom', {
  variants: {
    variant: {
      // No focus rim: the caret and the active line's markup show where focus is, and a writing surface that
      // lights up around the text pulls the eye off it.
      default: cn(inputSurfaceWithinStyle, 'rounded-md px-3 py-2', fieldErrorRimWithin),
      inline: '',
    },
  },
  defaultVariants: {
    variant: 'default',
  },
});

const basicSetup: BasicSetupOptions = {
  lineNumbers: false,
  foldGutter: false,
  highlightActiveLine: false,
  highlightActiveLineGutter: false,
  highlightSelectionMatches: false,
  bracketMatching: false,
  closeBrackets: false,
};

const markdownExtensions: Extension[] = [
  ...editorFocusExtensions,
  inlineFieldTheme,
  EditorView.lineWrapping,
  markdown({ base: markdownLanguage, codeLanguages }),
  proseStyle,
  livePreview,
  blockMarks,
  links,
  formattingKeymap,
  tabKeys,
  slashCommands,
  slashCue,
  autocompletion({ addToOptions: [{ render: completionIcon, position: 20 }] }),
];

const readOnly: Extension = [
  EditorState.readOnly.of(true),
  Prec.highest(EditorView.domEventHandlers({ paste: () => true })),
];

// Language data, like the slash commands, so both completion sources run in one autocomplete.
function variableExtensions(schema: JsonSchema): Extension[] {
  const autocomplete = createVariableCompletionSource(flattenSchemaToVariables(schema));
  return [markdownLanguage.data.of({ autocomplete }), variableHighlight];
}

export type MarkdownEditorProps = {
  value: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  editable?: boolean;
  autoFocus?: boolean;
  /** Paths the text can point to: typing `@` suggests them, matched fuzzily, and inserts the picked one as inline code. */
  files?: readonly string[];
  /** The `{{name}}` variables the text can use: typing `{{` suggests them, and they're highlighted. */
  variables?: JsonSchema;
  /** Lines held open while the text is shorter. Defaults to 3, for a document body; a block in a list uses 1. */
  minLines?: number;
  /** The line holding the caret, or each line the selection touches, shows its markdown as typed, `## ` before a heading; the other lines stay rendered. On by default. */
  revealMarkupOnActiveLine?: boolean;
} & VariantProps<typeof markdownEditorVariants> &
  Omit<HTMLAttributes<HTMLDivElement>, 'onChange'>;

export const MarkdownEditor = forwardRef<ReactCodeMirrorRef, MarkdownEditorProps>(function MarkdownEditor(
  {
    value,
    onChange,
    placeholder,
    editable = true,
    autoFocus,
    files,
    variables,
    minLines = 3,
    revealMarkupOnActiveLine = true,
    variant,
    className,
    id,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    'aria-describedby': ariaDescribedBy,
    'aria-invalid': ariaInvalid,
    ...props
  },
  ref,
) {
  const { contentAttributes } = useCodemirrorFieldAttributes(
    {
      id,
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledBy,
      'aria-describedby': ariaDescribedBy,
      'aria-invalid': ariaInvalid,
    },
    'Markdown editor',
  );
  const [toolbar] = useState(createSelectionToolbar);
  const [linkCard] = useState(createLinkCard);
  const extensions = useMemo(
    () => [
      ...markdownExtensions,
      contentAttributes,
      toolbar.extension,
      linkCard.extension,
      ...(files?.length ? [fileReferences(files)] : []),
      ...(variables ? variableExtensions(variables) : []),
      ...(editable ? [] : [readOnly]),
      ...(revealMarkupOnActiveLine ? [activeLineMarkup] : []),
      ...(minLines === 3 ? [] : [Prec.high(EditorView.theme({ '.cm-content': { minHeight: `${minLines}lh` } }))]),
    ],
    [contentAttributes, toolbar, linkCard, editable, files, variables, minLines, revealMarkupOnActiveLine],
  );

  return (
    <div className={cn(markdownEditorVariants({ variant }), className)} {...props}>
      <CodeMirror
        ref={ref}
        value={value}
        theme={codemirrorChrome('body')}
        extensions={extensions}
        onChange={onChange}
        editable={editable}
        placeholder={placeholder}
        autoFocus={autoFocus}
        basicSetup={basicSetup}
        indentWithTab={false}
      />
      <FormattingToolbar toolbar={toolbar} />
      <LinkCard card={linkCard} />
    </div>
  );
});
