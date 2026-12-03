import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import { useStoredAgents } from '@mastra/react/hooks/agents';
import { useStoredPromptBlock, useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useDebouncedCallback } from 'use-debounce';
import { BlockShell } from './block-shell';
import { DisplayConditionsDialog } from './display-conditions-dialog';
import type { InstructionBlock, RefInstructionBlock } from './types';
import { Badge } from '@/ds/components/Badge';
import { ContentBlock } from '@/ds/components/ContentBlocks';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { MarkdownEditor } from '@/ds/components/MarkdownEditor';
import { SkeletonRows } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';

import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { useLinkComponent } from '@/lib/framework';
import { cn } from '@/utils/cn';
import type { JsonSchema } from '@/utils/json-schema';
import type { RuleGroup } from '@/utils/rule-engine';

export interface AgentCMSRefBlockProps {
  index: number;
  block: RefInstructionBlock;
  onBlockChange?: (block: InstructionBlock) => void;
  onDelete?: (index: number) => void;
  onDereference?: (index: number, content: string) => void;
  className?: string;
  schema?: JsonSchema;
  readOnly?: boolean;
}

interface RefBlockContentProps {
  index: number;
  block: RefInstructionBlock;
  onRulesChange?: (rules: RuleGroup | undefined) => void;
  dragHandleProps?: DraggableProvidedDragHandleProps | null;
  onDelete?: () => void;
  onDereference?: (content: string) => void;
  schema?: JsonSchema;
  readOnly?: boolean;
}

// An empty schema still highlights {{name}} variables when the host declares none.
const ANY_VARIABLES: JsonSchema = { type: 'object', properties: {} };

const RefBlockContent = ({
  index,
  block,
  onRulesChange,
  dragHandleProps,
  onDelete,
  onDereference,
  schema,
  readOnly = false,
}: RefBlockContentProps) => {
  const { data: promptBlock, isLoading } = useStoredPromptBlock({
    blockId: block.promptBlockId,
    queryOptions: { enabled: Boolean(block.promptBlockId) },
  });
  const isDraft = promptBlock && !promptBlock.activeVersionId;
  const hasUnpublishedEdits = promptBlock && !!promptBlock.activeVersionId && !!promptBlock.hasDraft;
  const { updateStoredPromptBlock } = useStoredPromptBlockMutations({ blockId: block.promptBlockId });
  const { navigate, paths } = useLinkComponent();
  // Local state for the editor so edits aren't lost on query refetch
  const [localContent, setLocalContent] = useState('');
  const hasInitialized = useRef(false);
  const hasUserEdited = useRef(false);

  // Reset sync flags when the referenced block changes
  useEffect(() => {
    hasInitialized.current = false;
    hasUserEdited.current = false;
  }, [block.promptBlockId]);

  // Sync from server on first load (or when promptBlockId changes)
  useEffect(() => {
    if (promptBlock?.content != null && !hasInitialized.current && !hasUserEdited.current) {
      setLocalContent(promptBlock.content);
      hasInitialized.current = true;
    }
  }, [promptBlock?.content]);

  // Debounce persisting to the server (500ms after last keystroke)
  const debouncedSave = useDebouncedCallback((content: string) => {
    updateStoredPromptBlock.mutate({ content });
  }, 500);

  // Flush pending save on unmount so the last edit isn't lost
  useEffect(() => () => debouncedSave.flush(), [debouncedSave]);

  const handleContentChange = useCallback(
    (content: string) => {
      hasUserEdited.current = true;
      setLocalContent(content);
      debouncedSave(content);
    },
    [debouncedSave],
  );

  // "Used by" — find agents that reference this prompt block
  const { data: storedAgentsData } = useStoredAgents();
  const usedByAgents = useMemo(() => {
    if (!storedAgentsData?.agents) return [];
    return storedAgentsData.agents.filter(agent => {
      const instructions = agent.instructions;
      if (!Array.isArray(instructions)) return false;
      return instructions.some((instr: any) => instr.type === 'prompt_block_ref' && instr.id === block.promptBlockId);
    });
  }, [storedAgentsData?.agents, block.promptBlockId]);

  const label = `Block ${index + 1}`;
  const actions = promptBlock ? (
    <>
      {onRulesChange && (
        <DisplayConditionsDialog entityName={label} schema={schema} rules={block.rules} onRulesChange={onRulesChange} />
      )}
      <DropdownMenu>
        <DropdownMenu.Trigger variant="ghost" size="icon-sm" aria-label={`Open actions for ${promptBlock.name}`}>
          <IconDotGrid1x3Horizontal />
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" className="w-[280px]">
          <DropdownMenu.Label>
            <Txt as="span" variant="column" tone="ink" className="block">
              {promptBlock.name}
            </Txt>
            {promptBlock.description && (
              <Txt as="span" variant="meta" tone="muted" className="line-clamp-2">
                {promptBlock.description}
              </Txt>
            )}
          </DropdownMenu.Label>
          <DropdownMenu.Separator />
          <DropdownMenu.Item onSelect={() => navigate(paths.cmsPromptBlockEditLink(block.promptBlockId))}>
            <IconSquareArrowTopRight />
            Open prompt
          </DropdownMenu.Item>
          {onDereference && (
            <DropdownMenu.Item
              onSelect={() => {
                debouncedSave.flush();
                onDereference(localContent);
              }}
            >
              <IconSquareBehindSquare1 />
              Copy text into instructions
            </DropdownMenu.Item>
          )}
          {onDelete && (
            <DropdownMenu.Item variant="destructive" onSelect={onDelete}>
              <IconCrossMedium />
              Remove from instructions
            </DropdownMenu.Item>
          )}
          {usedByAgents.length > 0 && (
            <>
              <DropdownMenu.Separator />
              <DropdownMenu.Label>Used by {usedByAgents.map(agent => agent.name).join(', ')}</DropdownMenu.Label>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu>
    </>
  ) : undefined;

  return (
    <BlockShell label={label} dragHandleProps={dragHandleProps} inset readOnly={readOnly} actions={actions}>
      {isLoading ? (
        <SkeletonRows
          label="Loading prompt block"
          rows={2}
          className="gap-1"
          rowClassName="h-3.5"
          widths={['w-1/2', 'w-5/6', 'w-2/3', 'w-3/4']}
        />
      ) : promptBlock ? (
        <>
          <div className="flex items-center gap-1.5 pb-1 text-muted-foreground">
            <IconFileText className="size-icon-sm shrink-0" aria-label="Shared prompt" />
            <Txt as="span" variant="meta" tone="muted" className="truncate">
              {promptBlock.name}
            </Txt>
            {isDraft && (
              <Badge size="xs" variant="warning" aria-label="Draft prompt block">
                Draft
              </Badge>
            )}
            {hasUnpublishedEdits && (
              <Badge size="xs" variant="warning" aria-label="Unpublished prompt block edits">
                Unpublished edits
              </Badge>
            )}
          </div>

          {(isDraft || hasUnpublishedEdits) && (
            <div className="flex items-start gap-1.5 pb-1 text-warning-foreground">
              <IconExclamationTriangle className="mt-0.5 size-icon-sm shrink-0" aria-hidden="true" />
              <Txt as="span" variant="meta">
                {isDraft
                  ? 'This block is skipped at runtime until it is published.'
                  : 'Runtime uses the last published version until these edits are published.'}
              </Txt>
            </div>
          )}

          <MarkdownEditor
            variant="inline"
            minLines={1}
            aria-label={promptBlock.name}
            value={localContent}
            onChange={handleContentChange}
            placeholder="Referenced block is empty"
            variables={schema ?? ANY_VARIABLES}
            editable={!readOnly}
          />
        </>
      ) : (
        <Txt variant="caption" className="text-warning-foreground">
          Prompt block not found (ID: {block.promptBlockId})
        </Txt>
      )}
    </BlockShell>
  );
};

export const AgentCMSRefBlock = ({
  index,
  block,
  onBlockChange,
  onDelete,
  onDereference,
  className,
  schema,
  readOnly = false,
}: AgentCMSRefBlockProps) => {
  return (
    <ContentBlock index={index} draggableId={block.id} className={cn('group/block mb-2', className)}>
      {(dragHandleProps: DraggableProvidedDragHandleProps | null) => (
        <RefBlockContent
          index={index}
          block={block}
          onRulesChange={readOnly || !onBlockChange ? undefined : rules => onBlockChange({ ...block, rules })}
          dragHandleProps={dragHandleProps}
          onDelete={readOnly || !onDelete ? undefined : () => onDelete(index)}
          onDereference={readOnly || !onDereference ? undefined : (content: string) => onDereference(index, content)}
          schema={schema}
          readOnly={readOnly}
        />
      )}
    </ContentBlock>
  );
};
