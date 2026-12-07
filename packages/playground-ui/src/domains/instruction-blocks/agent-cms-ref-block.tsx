import type { StoredAgentResponse, StoredPromptBlockResponse } from '@mastra/client-js';
import { useEffect, useState } from 'react';
import { useDebouncedCallback } from 'use-debounce';
import { useAgentCMSBlocksContext } from './agent-cms-blocks-context';
import { DisplayConditionsDialog } from './display-conditions-dialog';
import { blockIndex, blockLabel, removeBlock, replaceBlock } from './instruction-block-list';
import { RefBlockFrame } from './ref-block-frame';
import type { RefInstructionBlock } from './types';
import { createInstructionBlock } from './types';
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

export interface AgentCMSRefBlockProps {
  block: RefInstructionBlock;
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

/**
 * A reference to a shared prompt: its text, edited in place for every agent that uses it. Its display conditions
 * belong to this reference alone.
 */
export function AgentCMSRefBlock({ block, promptBlock, usedBy = [], onSaveContent }: AgentCMSRefBlockProps) {
  const { items, onChange, schema, readOnly } = useAgentCMSBlocksContext();
  const { navigate, paths } = useLinkComponent();
  // The editor keeps its own text, so a refetch of the prompt doesn't undo what the person is typing.
  const [content, setContent] = useState(promptBlock.content);
  const save = useDebouncedCallback(onSaveContent, SAVE_DELAY_MS);

  // An exception to firing writes from events only (`rerender-no-actions-in-effects`): the person already typed the
  // edit, and the debounce only holds it back. Leaving the page or removing the block has no event of its own to send
  // it from, so the cleanup sends what is still held, or the last keystrokes are lost. With nothing held it does
  // nothing, so StrictMode's extra unmount sends nothing.
  useEffect(() => () => save.flush(), [save]);

  const handleContentChange = (next: string) => {
    setContent(next);
    save(next);
  };

  // Copying the text in keeps this reference's display conditions on the text block that replaces it.
  const copyIntoInstructions = () => {
    save.flush();
    onChange(replaceBlock(items, block.id, createInstructionBlock(content, block.rules)));
  };

  const label = blockLabel(blockIndex(items, block.id));
  const canEdit = !readOnly;
  // Runtime skips a prompt until it is published, and uses its published version until newer edits are.
  const isDraft = !promptBlock.activeVersionId;
  const hasUnpublishedEdits = !isDraft && Boolean(promptBlock.hasDraft);

  const actions = (
    <>
      {canEdit && (
        <DisplayConditionsDialog
          entityName={label}
          schema={schema}
          rules={block.rules}
          onRulesChange={rules => onChange(replaceBlock(items, block.id, { ...block, rules }))}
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
          {canEdit && (
            <DropdownMenu.Item onSelect={copyIntoInstructions}>
              <IconSquareBehindSquare1 />
              Copy text into instructions
            </DropdownMenu.Item>
          )}
          {canEdit && (
            <DropdownMenu.Item variant="destructive" onSelect={() => onChange(removeBlock(items, block.id))}>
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
    <RefBlockFrame block={block} actions={actions}>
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
