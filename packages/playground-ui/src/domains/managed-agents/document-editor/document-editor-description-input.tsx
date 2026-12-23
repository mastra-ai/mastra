import type { ComponentProps } from 'react';
import { headerFieldClassName } from './document-editor-header-field';
import { cn } from '@/lib/utils';

export type DocumentEditorDescriptionInputProps = Omit<ComponentProps<'textarea'>, 'className' | 'rows'> & {
  'aria-label': string;
};

/** The document's description, edited in place as `DocumentEditor.Header`'s description; grows with its text. */
export function DocumentEditorDescriptionInput(props: DocumentEditorDescriptionInputProps) {
  return <textarea rows={1} className={cn(headerFieldClassName, 'field-sizing-content resize-none')} {...props} />;
}
