import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import { AgentCMSRefBlock } from './agent-cms-ref-block';
import { BlockActions } from './block-actions';
import { BlockShell } from './block-shell';
import type { InstructionBlock, InlineInstructionBlock } from './types';
import { ContentBlock } from '@/ds/components/ContentBlocks';
import { MarkdownEditor } from '@/ds/components/MarkdownEditor';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/utils/cn';
import type { JsonSchema } from '@/utils/json-schema';
import type { RuleGroup } from '@/utils/rule-engine';
import { countLeafRules } from '@/utils/rule-engine';

export interface AgentCMSBlockProps {
  index: number;
  block: InstructionBlock;
  onBlockChange: (block: InstructionBlock) => void;
  onDelete?: (index: number) => void;
  onDereference?: (index: number, content: string) => void;
  onConvertToRef?: (sourceBlockId: string, promptBlockId: string) => void;
  placeholder?: string;
  className?: string;
  schema?: JsonSchema;
  autoFocus?: boolean;
  readOnly?: boolean;
}

interface InlineBlockContentProps {
  index: number;
  block: InlineInstructionBlock;
  onBlockChange: (block: InstructionBlock) => void;
  onConvertToRef?: (blockId: string) => void;
  placeholder?: string;
  dragHandleProps?: DraggableProvidedDragHandleProps | null;
  onDelete?: () => void;
  schema?: JsonSchema;
  autoFocus?: boolean;
  readOnly?: boolean;
}

// An empty schema still highlights {{name}} variables when the host declares none.
const ANY_VARIABLES: JsonSchema = { type: 'object', properties: {} };

const InlineBlockContent = ({
  index,
  block,
  onBlockChange,
  onConvertToRef,
  placeholder,
  dragHandleProps,
  onDelete,
  schema,
  autoFocus = false,
  readOnly = false,
}: InlineBlockContentProps) => {
  const label = `Block ${index + 1}`;

  const handleContentChange = (content: string) => {
    onBlockChange({ ...block, content });
  };

  const handleRulesChange = (ruleGroup: RuleGroup | undefined) => {
    onBlockChange({ ...block, rules: ruleGroup });
  };

  return (
    <BlockShell
      label={label}
      dragHandleProps={dragHandleProps}
      readOnly={readOnly}
      actions={
        <BlockActions
          // Remounts when saving is turned off, so a Save dialog it had open doesn't come back with it.
          key={onConvertToRef ? 'can-save' : 'no-save'}
          label={label}
          block={block}
          schema={schema}
          onRulesChange={handleRulesChange}
          onConvertToRef={onConvertToRef}
          onDelete={onDelete}
        />
      }
    >
      {countLeafRules(block.rules) > 0 && (
        <Txt as="p" variant="meta" tone="muted" className="pb-1">
          Only when its conditions match
        </Txt>
      )}
      <MarkdownEditor
        // The editor keeps the label it mounted with, so a block that moves needs a fresh one.
        key={label}
        variant="inline"
        minLines={1}
        aria-label={label}
        value={block.content}
        onChange={handleContentChange}
        placeholder={placeholder}
        variables={schema ?? ANY_VARIABLES}
        autoFocus={autoFocus}
        editable={!readOnly}
      />
    </BlockShell>
  );
};

export const AgentCMSBlock = ({
  index,
  block,
  onBlockChange,
  onDelete,
  onDereference,
  onConvertToRef,
  placeholder,
  className,
  schema,
  autoFocus,
  readOnly = false,
}: AgentCMSBlockProps) => {
  if (block.type === 'prompt_block_ref') {
    return (
      <AgentCMSRefBlock
        index={index}
        block={block}
        onBlockChange={onBlockChange}
        onDelete={readOnly ? undefined : onDelete}
        onDereference={readOnly ? undefined : onDereference}
        className={className}
        schema={schema}
        readOnly={readOnly}
      />
    );
  }

  return (
    <ContentBlock index={index} draggableId={block.id} className={cn('group/block mb-2', className)}>
      {(dragHandleProps: DraggableProvidedDragHandleProps | null) => (
        <InlineBlockContent
          index={index}
          block={block}
          onBlockChange={onBlockChange}
          onConvertToRef={
            onConvertToRef ? (promptBlockId: string) => onConvertToRef(block.id, promptBlockId) : undefined
          }
          placeholder={placeholder}
          dragHandleProps={dragHandleProps}
          onDelete={onDelete ? () => onDelete(index) : undefined}
          schema={schema}
          autoFocus={autoFocus}
          readOnly={readOnly}
        />
      )}
    </ContentBlock>
  );
};
