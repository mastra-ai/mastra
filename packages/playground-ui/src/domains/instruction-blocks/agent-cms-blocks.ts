import { AgentCMSBlocksAddMenu } from './agent-cms-blocks-add-menu';
import { AgentCMSBlocksList } from './agent-cms-blocks-list';
import { AgentCMSBlocksRoot } from './agent-cms-blocks-root';
import { AgentCMSRefBlock } from './agent-cms-ref-block';
import { AgentCMSRefBlockError } from './agent-cms-ref-block-error';
import { AgentCMSRefBlockMissing } from './agent-cms-ref-block-missing';
import { AgentCMSRefBlockSkeleton } from './agent-cms-ref-block-skeleton';
import { AgentCMSTextBlock } from './agent-cms-text-block';
import { PromptBlockPickerDialog } from './prompt-block-picker-dialog';
import { PromptBlockPickerDialogError } from './prompt-block-picker-dialog-error';
import { PromptBlockPickerDialogSkeleton } from './prompt-block-picker-dialog-skeleton';

/**
 * An agent's instruction blocks as a compound component that never fetches. The host places the parts in an
 * `AgentCMSBlocksLayout`, draws each block, and loads what a reference or the picker needs in components of its own
 * that branch between a part and its skeleton, error or missing state. `readOnly` is the root's alone: each part reads
 * it and drops what would change the blocks, so the host composes the same parts either way.
 *
 * @example
 * <AgentCMSBlocks items={items} onChange={onChange} schema={schema} readOnly={readOnly}>
 *   <AgentCMSBlocksLayout
 *     list={
 *       <AgentCMSBlocks.List>
 *         {items.map(block =>
 *           block.type === 'prompt_block_ref' ? (
 *             <HostPromptBlockRef key={block.id} block={block} />
 *           ) : (
 *             <AgentCMSBlocks.Text key={block.id} block={block} onCreatePromptBlock={createPromptBlock} />
 *           ),
 *         )}
 *       </AgentCMSBlocks.List>
 *     }
 *     addMenu={<AgentCMSBlocks.AddMenu picker={<HostPromptBlockPicker />} />}
 *   />
 * </AgentCMSBlocks>
 */
export const AgentCMSBlocks = Object.assign(AgentCMSBlocksRoot, {
  List: AgentCMSBlocksList,
  Text: AgentCMSTextBlock,
  Ref: AgentCMSRefBlock,
  RefSkeleton: AgentCMSRefBlockSkeleton,
  RefError: AgentCMSRefBlockError,
  RefMissing: AgentCMSRefBlockMissing,
  AddMenu: AgentCMSBlocksAddMenu,
  Picker: PromptBlockPickerDialog,
  PickerSkeleton: PromptBlockPickerDialogSkeleton,
  PickerError: PromptBlockPickerDialogError,
});
