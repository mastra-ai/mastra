import type { ComponentProps } from 'react';
import { headerFieldClassName } from './document-editor-header-field';

export type DocumentEditorTitleInputProps = Omit<ComponentProps<'input'>, 'className' | 'type'> & {
  'aria-label': string;
};

/** The document's name, edited in place as `DocumentEditor.Header`'s title. */
export function DocumentEditorTitleInput(props: DocumentEditorTitleInputProps) {
  return <input type="text" autoComplete="off" className={headerFieldClassName} {...props} />;
}
