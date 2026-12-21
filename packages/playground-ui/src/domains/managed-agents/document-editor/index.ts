import { DocumentEditorBodySkeleton } from './document-editor-body-skeleton';
import { DocumentEditorDescriptionInput } from './document-editor-description-input';
import { DocumentEditorDetails } from './document-editor-details';
import { DocumentEditorFact } from './document-editor-fact';
import { DocumentEditorHeader } from './document-editor-header';
import { DocumentEditorMain } from './document-editor-main';
import { DocumentEditorRoot } from './document-editor-root';
import { DocumentEditorSection } from './document-editor-section';
import { DocumentEditorTitleInput } from './document-editor-title-input';

export const DocumentEditor = Object.assign(DocumentEditorRoot, {
  Main: DocumentEditorMain,
  Header: DocumentEditorHeader,
  TitleInput: DocumentEditorTitleInput,
  DescriptionInput: DocumentEditorDescriptionInput,
  BodySkeleton: DocumentEditorBodySkeleton,
  Details: DocumentEditorDetails,
  Section: DocumentEditorSection,
  Fact: DocumentEditorFact,
});
export type { DocumentEditorProps } from './document-editor-root';
export type { DocumentEditorMainProps } from './document-editor-main';
export type { DocumentEditorHeaderProps } from './document-editor-header';
export type { DocumentEditorDetailsProps } from './document-editor-details';
export type { DocumentEditorSectionProps } from './document-editor-section';
export type { DocumentEditorFactProps } from './document-editor-fact';
export type { DocumentEditorTitleInputProps } from './document-editor-title-input';
export type { DocumentEditorDescriptionInputProps } from './document-editor-description-input';
