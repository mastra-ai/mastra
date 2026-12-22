import { PromptBlockEditContent } from './prompt-block-edit-content';
import { PromptBlockEditContentSkeleton } from './prompt-block-edit-content-skeleton';
import { PromptBlockEditCreateAction } from './prompt-block-edit-create-action';
import { PromptBlockEditDetails } from './prompt-block-edit-details';
import { PromptBlockEditDetailsSkeleton } from './prompt-block-edit-details-skeleton';
import { PromptBlockEditPreviousVersionNotice } from './prompt-block-edit-previous-version-notice';
import { PromptBlockEditRoot } from './prompt-block-edit-root';
import { PromptBlockEditSaveActions } from './prompt-block-edit-save-actions';
import { PromptBlockEditSaveActionsSkeleton } from './prompt-block-edit-save-actions-skeleton';
import { PromptBlockEditUsedBy } from './prompt-block-edit-used-by';
import { PromptBlockEditUsedByError } from './prompt-block-edit-used-by-error';
import { PromptBlockEditUsedBySkeleton } from './prompt-block-edit-used-by-skeleton';
import { PromptBlockEditVariables } from './prompt-block-edit-variables';
import { PromptBlockEditVariablesSkeleton } from './prompt-block-edit-variables-skeleton';
import { PromptBlockEditVersionError } from './prompt-block-edit-version-error';

/**
 * A prompt block's editor as a compound component that never fetches and takes no loading flag. The host loads the
 * block (and the picked version), keys the root by block and version, places the parts in a `PromptBlockEditLayout`
 * and passes the callbacks that save. While the source loads, it renders the layout with the skeletons and no root.
 *
 * @example
 * if (block.isPending) {
 *   return (
 *     <PromptBlockEditLayout
 *       sidebar={<><PromptBlockEdit.DetailsSkeleton /><PromptBlockEdit.VariablesSkeleton /></>}
 *       actions={<PromptBlockEdit.SaveActionsSkeleton />}
 *       content={<PromptBlockEdit.ContentSkeleton />}
 *     />
 *   );
 * }
 *
 * <PromptBlockEdit key={`${block.id}:${version?.id ?? 'latest'}`} source={version ?? block}>
 *   <PromptBlockEditLayout
 *     sidebar={<><PromptBlockEdit.Details /><PromptBlockEdit.Variables /><HostUsedBy blockId={block.id} /></>}
 *     actions={<PromptBlockEdit.SaveActions hasDraft={block.hasDraft} onSaveDraft={save} onPublish={publish} />}
 *     content={<PromptBlockEdit.Content />}
 *   />
 * </PromptBlockEdit>
 */
export const PromptBlockEdit = Object.assign(PromptBlockEditRoot, {
  Details: PromptBlockEditDetails,
  DetailsSkeleton: PromptBlockEditDetailsSkeleton,
  Variables: PromptBlockEditVariables,
  VariablesSkeleton: PromptBlockEditVariablesSkeleton,
  UsedBy: PromptBlockEditUsedBy,
  UsedBySkeleton: PromptBlockEditUsedBySkeleton,
  UsedByError: PromptBlockEditUsedByError,
  Content: PromptBlockEditContent,
  ContentSkeleton: PromptBlockEditContentSkeleton,
  SaveActions: PromptBlockEditSaveActions,
  SaveActionsSkeleton: PromptBlockEditSaveActionsSkeleton,
  CreateAction: PromptBlockEditCreateAction,
  PreviousVersionNotice: PromptBlockEditPreviousVersionNotice,
  VersionError: PromptBlockEditVersionError,
});
