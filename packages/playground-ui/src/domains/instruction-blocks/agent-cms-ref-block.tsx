import type { StoredAgentResponse, StoredPromptBlockResponse } from '@mastra/client-js';
import { useEffect, useState } from 'react';
import { useDebouncedCallback } from 'use-debounce';
import { DisplayConditionsDialog } from './display-conditions-dialog';
import { RefBlockFrame } from './ref-block-frame';
import type { AgentCMSRefBlockSlotProps } from './ref-block-slot-props';
import { Badge } from '@/ds/components/Badge';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { MarkdownEditor } from '@/ds/components/MarkdownEditor';
import { Txt } from '@/ds/components/Txt';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';
import { IconSquareBehindSquare1 } from '@/ds/icons/central/IconSquareBehindSquare1';
import { useLinkComponent } from '@/lib/framework';
import type { JsonSchema } from '@/utils/json-schema';

export type { AgentCMSRefBlockSlotProps, AgentCMSRefBlockFrameProps } from './ref-block-slot-props';

export interface AgentCMSRefBlockProps extends AgentCMSRefBlockSlotProps {
  /** The shared prompt the block references, loaded by the host. Its text seeds the editor. */
  promptBlock: StoredPromptBlockResponse;
  /** The agents whose instructions reference the prompt; see `agentsUsingPromptBlock`. */
  usedBy?: Array<Pick<StoredAgentResponse, 'id' | 'name'>>;
  /** Saves the shared prompt's text. Called 500ms after the last keystroke, and on unmount for a pending edit. */
  onSaveContent: (content: string) => void;
}

// An empty schema still highlights {{name}} variables when the host declares none.
const ANY_VARIABLES: JsonSchema = { type: 'object', properties: {} };

const SAVE_DELAY_MS = 500;

/** A reference to a shared prompt: its text, edited in place for every agent that uses it. */
export function AgentCMSRefBlock({
  index,
  block,
  onBlockChange,
  onDelete,
  onDereference,
  className,
  schema,
  readOnly = false,
  promptBlock,
  usedBy = [],
  onSaveContent,
}: AgentCMSRefBlockProps) {
  const { navigate, paths } = useLinkComponent();
  // The editor keeps its own text, so a refetch of the prompt doesn't undo what the person is typing.
  const [content, setContent] = useState(promptBlock.content);
  const save = useDebouncedCallback(onSaveContent, SAVE_DELAY_MS);

  // Flush a pending save on unmount so the last edit isn't lost.
  useEffect(() => () => save.flush(), [save]);

  const handleContentChange = (next: string) => {
    setContent(next);
    save(next);
  };

  const label = `Block ${index + 1}`;
  const canEdit = !readOnly;
  // Runtime skips a prompt until it is published, and uses its published version until newer edits are.
  const isDraft = !promptBlock.activeVersionId;
  const hasUnpublishedEdits = !isDraft && Boolean(promptBlock.hasDraft);
  const onRulesChange = canEdit && onBlockChange ? onBlockChange : undefined;

  const actions = (
    <>
      {onRulesChange && (
        <DisplayConditionsDialog
          entityName={label}
          schema={schema}
          rules={block.rules}
          onRulesChange={rules => onRulesChange({ ...block, rules })}
        />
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
              <Txt as="span" variant="meta" tone="muted" lines={2}>
                {promptBlock.description}
              </Txt>
            )}
          </DropdownMenu.Label>
          <DropdownMenu.Separator />
          <DropdownMenu.Item onSelect={() => navigate(paths.cmsPromptBlockEditLink(block.promptBlockId))}>
            <IconSquareArrowTopRight />
            Open prompt
          </DropdownMenu.Item>
          {canEdit && onDereference && (
            <DropdownMenu.Item
              onSelect={() => {
                save.flush();
                onDereference(index, content);
              }}
            >
              <IconSquareBehindSquare1 />
              Copy text into instructions
            </DropdownMenu.Item>
          )}
          {canEdit && onDelete && (
            <DropdownMenu.Item variant="destructive" onSelect={() => onDelete(index)}>
              <IconCrossMedium />
              Remove from instructions
            </DropdownMenu.Item>
          )}
          {usedBy.length > 0 && (
            <>
              <DropdownMenu.Separator />
              <DropdownMenu.Label>Used by {usedBy.map(agent => agent.name).join(', ')}</DropdownMenu.Label>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu>
    </>
  );

  return (
    <RefBlockFrame index={index} block={block} className={className} readOnly={readOnly} actions={actions}>
      <div className="flex items-center gap-1.5 pb-1 text-muted-foreground">
        <IconFileText className="size-icon-sm shrink-0" aria-label="Shared prompt" />
        <Txt as="span" variant="meta" tone="muted" truncate>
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
        value={content}
        onChange={handleContentChange}
        placeholder="Referenced block is empty"
        variables={schema ?? ANY_VARIABLES}
        editable={canEdit}
      />
    </RefBlockFrame>
  );
}
