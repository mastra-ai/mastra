import { Badge } from '@mastra/playground-ui/components/Badge';
import { CopyButton } from '@mastra/playground-ui/components/CopyButton';
import { InlineCode } from '@mastra/playground-ui/components/InlineCode';
import { ScrollArea } from '@mastra/playground-ui/components/ScrollArea';
import { Skeleton } from '@mastra/playground-ui/components/Skeleton';
import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { Tab, TabContent, TabList, Tabs } from '@mastra/playground-ui/components/Tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@mastra/playground-ui/components/Tooltip';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconChip } from '@mastra/playground-ui/icons/central/IconChip';
import { IconCodeBrackets } from '@mastra/playground-ui/icons/central/IconCodeBrackets';
import { IconMaintenance } from '@mastra/playground-ui/icons/central/IconMaintenance';
import { Icon } from '@mastra/playground-ui/icons/Icon';
import { cn } from '@mastra/playground-ui/utils/cn';
import type { JsonSchemaProperty } from '@mastra/playground-ui/utils/json-schema';
import { useCompareAgentVersions } from '@mastra/react/hooks/agents';
import { lazy, Suspense, useMemo } from 'react';
import { useAgentEditFormContext } from '../../context/agent-edit-form-context';
import { getEditorOwnership } from '../../utils/editor-ownership';
import { InstructionBlocksPage } from '../agent-cms-pages/instruction-blocks-page';
import { ToolsPage } from '../agent-cms-pages/tools-page';
import { useStoredPromptBlock } from '@/domains/prompt-blocks';

type AgentConfigTab = 'variables' | 'instructions' | 'tools';

function ConfigTabLabel({ title, icon, badge }: { title: string; icon: React.ReactNode; badge?: React.ReactNode }) {
  return (
    <>
      <Icon size="xs">{icon}</Icon>
      <Txt as="span" variant="caption">
        {title}
      </Txt>
      {badge !== undefined && badge !== null ? <> {badge}</> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Read-only variable property renderer (recursive for nested objects)
// ---------------------------------------------------------------------------

function VariableProperty({ name, prop, depth }: { name: string; prop: JsonSchemaProperty; depth: number }) {
  const typeLabel = Array.isArray(prop.type) ? prop.type.filter((t: string) => t !== 'null').join(' | ') : prop.type;
  const properties = prop.properties;
  const hasChildren = prop.type === 'object' && properties && Object.keys(properties).length > 0;

  return (
    <div style={depth > 0 ? { paddingLeft: depth * 12 } : undefined}>
      <div className="flex items-center gap-2 py-1">
        <InlineCode size="caption" tone="ink">
          {name}
        </InlineCode>
        {typeLabel && (
          <InlineCode size="caption" tone="muted">
            {typeLabel}
          </InlineCode>
        )}
        {prop.description && (
          <Txt as="span" variant="caption" tone="muted" truncate>
            {prop.description}
          </Txt>
        )}
      </div>
      {hasChildren && (
        <div className="ml-1 border-l border-border">
          {Object.entries(properties).map(([childName, childProp]) => (
            <VariableProperty key={childName} name={childName} prop={childProp} depth={depth + 1} />
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Diff-aware read-only views
// ---------------------------------------------------------------------------

// The diff highlighter is heavy, so it loads only when a version diff shows.
const CodeDiff = lazy(() =>
  import('@mastra/playground-ui/components/CodeDiff').then(({ CodeDiff }) => ({ default: CodeDiff })),
);

/** The ink of a tool or variable name in a version diff. */
const diffTones = { removed: 'destructive', added: 'success', same: undefined } as const;

/** One instruction block's text before and after, as a unified diff, with the block's copy button on top. */
function BlockDiff({ block, before, after }: { block?: Record<string, unknown>; before: string; after: string }) {
  return (
    <div className="relative">
      {block && (
        <div className="absolute top-2 right-2 z-10">
          <BlockCopyButton block={block} />
        </div>
      )}
      <Suspense fallback={<Skeleton className="h-32" />}>
        <CodeDiff codeA={before} codeB={after} filename="instructions.md" layout="unified" />
      </Suspense>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Per-block content helpers (raw template text, not resolved)
// ---------------------------------------------------------------------------

function getRawBlockContent(block: Record<string, unknown>): string | null {
  if (block.type === 'prompt_block' && typeof block.content === 'string') {
    return block.content;
  }
  return null;
}

function RefBlockCopyContent({ promptBlockId }: { promptBlockId: string }) {
  const { data: promptBlock } = useStoredPromptBlock({
    blockId: promptBlockId,
    queryOptions: { enabled: Boolean(promptBlockId) },
  });
  const content = promptBlock?.content ?? '';
  if (!content) return null;
  return <CopyButton content={content} tooltip="Copy prompt block text" />;
}

function BlockCopyButton({ block }: { block: Record<string, unknown> }) {
  const rawContent = getRawBlockContent(block);
  if (rawContent) {
    return <CopyButton content={rawContent} tooltip="Copy prompt text" />;
  }
  if (block.type === 'prompt_block_ref' && (typeof block.promptBlockId === 'string' || typeof block.id === 'string')) {
    return <RefBlockCopyContent promptBlockId={(block.promptBlockId as string) ?? (block.id as string)} />;
  }
  return null;
}

function InstructionsDiffView({ previousBlocks, currentBlocks }: { previousBlocks: unknown; currentBlocks: unknown }) {
  const prevBlocksArr = Array.isArray(previousBlocks) ? previousBlocks : [];
  const currBlocksArr = Array.isArray(currentBlocks) ? currentBlocks : [];

  // Build a map of current blocks by position for per-block comparison
  const currContentByIdx = currBlocksArr.map((b: Record<string, unknown>) => getRawBlockContent(b) ?? '');
  const prevContentByIdx = prevBlocksArr.map((b: Record<string, unknown>) => getRawBlockContent(b) ?? '');

  // If only one block on each side, show a simple diff
  if (prevBlocksArr.length <= 1 && currBlocksArr.length <= 1) {
    const oldStr = prevContentByIdx[0] ?? '';
    const newStr = currContentByIdx[0] ?? '';
    const block = prevBlocksArr[0] as Record<string, unknown> | undefined;

    if (oldStr === newStr) {
      return (
        <div className="relative rounded-md bg-nested p-3">
          {block && (
            <div className="absolute top-2 right-2">
              <BlockCopyButton block={block} />
            </div>
          )}
          <Txt variant="caption" tone="muted" font="mono" wrap="pre">
            {oldStr || '(empty)'}
          </Txt>
        </div>
      );
    }

    return <BlockDiff block={block} before={oldStr} after={newStr} />;
  }

  // Multiple blocks: show per-block with individual copy buttons
  const maxLen = Math.max(prevBlocksArr.length, currBlocksArr.length);
  return (
    <div className="flex flex-col gap-2">
      {Array.from({ length: maxLen }, (_, idx) => {
        const prevBlock = prevBlocksArr[idx] as Record<string, unknown> | undefined;
        const currBlock = currBlocksArr[idx] as Record<string, unknown> | undefined;
        const oldStr = prevContentByIdx[idx] ?? '';
        const newStr = currContentByIdx[idx] ?? '';

        if (!prevBlock && currBlock) {
          return (
            <div key={idx} className="flex flex-col gap-1">
              <Txt variant="meta" tone="success">
                + Added block
              </Txt>
              <BlockDiff before="" after={newStr} />
            </div>
          );
        }

        if (prevBlock && !currBlock) {
          return (
            <div key={idx} className="flex flex-col gap-1">
              <Txt variant="meta" tone="destructive">
                − Removed in latest
              </Txt>
              <BlockDiff block={prevBlock} before={oldStr} after="" />
            </div>
          );
        }

        if (oldStr === newStr) {
          return (
            <div key={idx} className="relative rounded-md bg-nested p-3">
              {prevBlock && (
                <div className="absolute top-2 right-2">
                  <BlockCopyButton block={prevBlock} />
                </div>
              )}
              <Txt variant="caption" tone="muted" font="mono" wrap="pre">
                {oldStr || '(empty)'}
              </Txt>
            </div>
          );
        }

        return <BlockDiff key={idx} block={prevBlock} before={oldStr} after={newStr} />;
      })}
    </div>
  );
}

function RefBlockPreview({ promptBlockId }: { promptBlockId: string }) {
  const { data: promptBlock, isLoading } = useStoredPromptBlock({
    blockId: promptBlockId,
    queryOptions: { enabled: Boolean(promptBlockId) },
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-4">
        <Spinner className="h-4 w-4" />
      </div>
    );
  }

  const content = promptBlock?.content ?? '';
  return (
    <div className="relative rounded-md bg-nested p-3">
      {content && (
        <div className="absolute top-2 right-2">
          <CopyButton content={content} tooltip="Copy prompt block text" />
        </div>
      )}
      {promptBlock?.name && (
        <Txt variant="meta" tone="muted" className="mb-1">
          {promptBlock.name}
        </Txt>
      )}
      <Txt variant="caption" tone="muted" font="mono" wrap="pre">
        {content || '(empty)'}
      </Txt>
    </div>
  );
}

function ReadOnlyInstructions({ blocks }: { blocks: unknown }) {
  const blocksArr = Array.isArray(blocks) ? blocks : [];

  if (blocksArr.length === 0) {
    return (
      <Txt variant="caption" tone="muted" className="my-2">
        No instruction blocks configured
      </Txt>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {blocksArr.map((block: Record<string, unknown>, idx: number) => {
        if (block.type === 'prompt_block_ref') {
          const refId = (block.promptBlockId as string) ?? (block.id as string);
          return <RefBlockPreview key={refId ?? idx} promptBlockId={refId} />;
        }

        const content = typeof block.content === 'string' ? block.content : '';
        return (
          <div key={(block.id as string) ?? idx} className="relative rounded-md bg-nested p-3">
            {content && (
              <div className="absolute top-2 right-2">
                <CopyButton content={content} tooltip="Copy prompt text" />
              </div>
            )}
            <Txt variant="caption" tone="muted" font="mono" wrap="pre">
              {content || '(empty)'}
            </Txt>
          </div>
        );
      })}
    </div>
  );
}

function ToolsDiffView({
  previousTools,
  currentTools,
}: {
  previousTools: Record<string, unknown> | undefined;
  currentTools: Record<string, unknown> | undefined;
}) {
  const prevKeys = new Set(previousTools ? Object.keys(previousTools) : []);
  const currKeys = new Set(currentTools ? Object.keys(currentTools) : []);

  const allKeys = [...new Set([...prevKeys, ...currKeys])].sort();

  return (
    <div className="flex flex-col gap-1.5">
      {allKeys.map(tool => {
        const inPrev = prevKeys.has(tool);
        const inCurr = currKeys.has(tool);

        let status: 'same' | 'added' | 'removed';
        if (inPrev && inCurr) status = 'same';
        else if (inPrev) status = 'removed';
        else status = 'added';

        return (
          <div
            key={tool}
            className={cn(
              'flex items-center gap-2 rounded-md border px-3 py-1.5',
              status === 'removed' && 'border-destructive-edge bg-destructive-subtle',
              status === 'added' && 'border-success-edge bg-success-subtle',
              status === 'same' && 'border-border bg-background',
            )}
          >
            <Txt variant="caption" font="mono" tone={diffTones[status]}>
              {status === 'removed' ? <del>{tool}</del> : tool}
            </Txt>
            {status === 'removed' && (
              <Badge variant="destructive" className="ml-auto">
                removed in latest
              </Badge>
            )}
            {status === 'added' && (
              <Badge variant="success" className="ml-auto">
                added in latest
              </Badge>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ReadOnlyTools({ tools }: { tools: Record<string, unknown> | undefined }) {
  const entries = tools ? Object.entries(tools) : [];

  if (entries.length === 0) {
    return (
      <Txt variant="caption" tone="muted" className="my-2">
        No tools configured
      </Txt>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      {entries.map(([id, config]) => (
        <div key={id} className="rounded-md bg-nested px-3 py-1.5">
          <Txt variant="caption" tone="ink" font="mono">
            {id}
          </Txt>
          {(config as Record<string, unknown>)?.description ? (
            <Txt variant="meta" tone="muted" className="mt-0.5">
              {String((config as Record<string, unknown>).description)}
            </Txt>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function VariablesDiffView({
  previousVars,
  currentVars,
}: {
  previousVars: Record<string, unknown> | undefined;
  currentVars: Record<string, unknown> | undefined;
}) {
  const prevProps = (previousVars as Record<string, Record<string, unknown>> | undefined)?.properties ?? {};
  const currProps = (currentVars as Record<string, Record<string, unknown>> | undefined)?.properties ?? {};

  const prevKeys = new Set(Object.keys(prevProps));
  const currKeys = new Set(Object.keys(currProps));
  const allKeys = [...new Set([...prevKeys, ...currKeys])].sort();

  if (allKeys.length === 0) {
    return (
      <Txt variant="caption" tone="muted" className="my-2">
        No variables configured
      </Txt>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      {allKeys.map(name => {
        const inPrev = prevKeys.has(name);
        const inCurr = currKeys.has(name);

        let status: 'same' | 'added' | 'removed';
        if (inPrev && inCurr) status = 'same';
        else if (inPrev) status = 'removed';
        else status = 'added';

        return (
          <div
            key={name}
            className={cn(
              'flex items-center gap-2 rounded-md border px-3 py-1.5',
              status === 'removed' && 'border-destructive-edge bg-destructive-subtle',
              status === 'added' && 'border-success-edge bg-success-subtle',
              status === 'same' && 'border-border bg-background',
            )}
          >
            <Txt variant="caption" font="mono" tone={diffTones[status]}>
              {status === 'removed' ? <del>{`{{${name}}}`}</del> : `{{${name}}}`}
            </Txt>
            {status === 'removed' && (
              <Badge variant="destructive" className="ml-auto">
                removed in latest
              </Badge>
            )}
            {status === 'added' && (
              <Badge variant="success" className="ml-auto">
                added in latest
              </Badge>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ReadOnlyVariables({ variables }: { variables: Record<string, unknown> | undefined }) {
  const props = (variables as Record<string, Record<string, unknown>> | undefined)?.properties ?? {};
  const entries = Object.entries(props);

  if (entries.length === 0) {
    return (
      <Txt variant="caption" tone="muted" className="my-2">
        No variables configured
      </Txt>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      {entries.map(([name, schema]) => (
        <div key={name} className="flex items-center gap-2 rounded-md bg-nested px-3 py-1.5">
          <Txt variant="caption" tone="ink" font="mono">
            {`{{${name}}}`}
          </Txt>
          {(schema as Record<string, unknown>)?.type ? (
            <Badge>{String((schema as Record<string, unknown>).type)}</Badge>
          ) : null}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Read-only config with diff highlighting
// ---------------------------------------------------------------------------

function ReadOnlyConfigWithDiff({
  agentId,
  selectedVersionId,
  latestVersionId,
}: {
  agentId: string;
  selectedVersionId: string;
  latestVersionId: string;
}) {
  const { form } = useAgentEditFormContext();
  const tools = form.watch('tools');
  const variables = form.watch('variables');
  const instructionBlocks = form.watch('instructionBlocks');
  const toolCount = tools ? Object.keys(tools).length : 0;

  const { data: compareData, isLoading: isLoadingCompare } = useCompareAgentVersions({
    agentId,
    fromVersionId: selectedVersionId,
    toVersionId: latestVersionId,
    queryOptions: { enabled: !!agentId && !!selectedVersionId && !!latestVersionId },
  });

  const diffMap = useMemo(() => {
    const map = new Map<string, { previousValue: unknown; currentValue: unknown }>();
    if (compareData?.diffs) {
      for (const diff of compareData.diffs) {
        map.set(diff.field, { previousValue: diff.previousValue, currentValue: diff.currentValue });
      }
    }
    return map;
  }, [compareData]);

  const instructionsDiff = diffMap.get('instructions');
  const toolsDiff = diffMap.get('tools');
  const variablesDiff = diffMap.get('requestContextSchema');

  const instructionsBadge = instructionsDiff ? (
    <Badge variant="warning" size="sm">
      modified
    </Badge>
  ) : null;
  const toolsBadge = toolsDiff ? (
    <Badge variant="warning" size="sm">
      modified
    </Badge>
  ) : toolCount > 0 ? (
    <Badge size="sm">{`${toolCount}`}</Badge>
  ) : null;
  const variablesBadge = variablesDiff ? (
    <Badge variant="warning" size="sm">
      modified
    </Badge>
  ) : null;

  if (isLoadingCompare) {
    return (
      <div className="flex items-center justify-center py-6">
        <Spinner className="h-5 w-5" />
      </div>
    );
  }

  return (
    <Tabs<AgentConfigTab> defaultTab="variables" layout="flow" className="min-h-full">
      <TabList variant="pill-ghost" className="shrink-0">
        <Tab value="variables">
          <ConfigTabLabel title="Variables" icon={<IconCodeBrackets />} badge={variablesBadge} />
        </Tab>
        <Tab value="instructions">
          <ConfigTabLabel title="System Prompt" icon={<IconChip />} badge={instructionsBadge} />
        </Tab>
        <Tab value="tools">
          <ConfigTabLabel title="Tools" icon={<IconMaintenance />} badge={toolsBadge} />
        </Tab>
      </TabList>

      <TabContent value="variables" flush>
        <div className="p-4">
          {variablesDiff ? (
            <VariablesDiffView
              previousVars={variablesDiff.previousValue as Record<string, unknown> | undefined}
              currentVars={variablesDiff.currentValue as Record<string, unknown> | undefined}
            />
          ) : (
            <ReadOnlyVariables variables={variables as Record<string, unknown> | undefined} />
          )}
        </div>
      </TabContent>

      <TabContent value="instructions" flush>
        <div className="p-4">
          {instructionsDiff ? (
            <InstructionsDiffView
              previousBlocks={instructionsDiff.previousValue}
              currentBlocks={instructionsDiff.currentValue}
            />
          ) : (
            <ReadOnlyInstructions blocks={instructionBlocks} />
          )}
        </div>
      </TabContent>

      <TabContent value="tools" flush>
        <div className="p-4">
          {toolsDiff ? (
            <ToolsDiffView
              previousTools={toolsDiff.previousValue as Record<string, unknown> | undefined}
              currentTools={toolsDiff.currentValue as Record<string, unknown> | undefined}
            />
          ) : (
            <ReadOnlyTools tools={tools} />
          )}
        </div>
      </TabContent>
    </Tabs>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface AgentPlaygroundConfigProps {
  agentId: string;
  selectedVersionId?: string;
  latestVersionId?: string;
}

export function AgentPlaygroundConfig({ agentId, selectedVersionId, latestVersionId }: AgentPlaygroundConfigProps) {
  const { form, readOnly, isCodeAgentOverride, editorConfig } = useAgentEditFormContext();
  const { isInstructionsLocked } = getEditorOwnership(isCodeAgentOverride, editorConfig);
  const tools = form.watch('tools');
  const instructionBlocks = form.watch('instructionBlocks');
  const variables = form.watch('variables');
  const toolCount = tools ? Object.keys(tools).length : 0;

  const variableEntries = useMemo(() => Object.entries(variables?.properties ?? {}), [variables]);

  const showDiff = readOnly && !!selectedVersionId && !!latestVersionId && selectedVersionId !== latestVersionId;

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-border px-4 py-3" />

      <ScrollArea className="min-h-0 flex-1">
        {showDiff ? (
          <ReadOnlyConfigWithDiff
            agentId={agentId}
            selectedVersionId={selectedVersionId}
            latestVersionId={latestVersionId}
          />
        ) : (
          <Tabs<AgentConfigTab> defaultTab="variables" layout="flow" className="min-h-full">
            <TabList variant="pill-ghost" className="shrink-0">
              <Tab value="variables">
                <ConfigTabLabel title="Variables" icon={<IconCodeBrackets />} />
              </Tab>
              <Tab value="instructions">
                <ConfigTabLabel title="System Prompt" icon={<IconChip />} />
              </Tab>
              <Tab value="tools">
                <ConfigTabLabel
                  title="Tools"
                  icon={<IconMaintenance />}
                  badge={toolCount > 0 ? <Badge size="sm">{`${toolCount}`}</Badge> : undefined}
                />
              </Tab>
            </TabList>

            <TabContent value="variables" flush>
              <div className="flex flex-col gap-1 px-4 py-4">
                {variableEntries.length > 0 ? (
                  <div className="flex flex-col">
                    {variableEntries.map(([name, prop]) => (
                      <VariableProperty key={name} name={name} prop={prop} depth={0} />
                    ))}
                  </div>
                ) : null}
                <Txt variant="meta" tone="muted" className="mt-1">
                  {variableEntries.length > 0
                    ? 'Defined via requestContextSchema in code.'
                    : 'No variables defined. Add a requestContextSchema to your agent to define variables.'}
                </Txt>
              </div>
            </TabContent>

            <TabContent value="instructions" flush>
              <div className="px-4 pb-4">
                <div className="flex flex-col gap-3 pt-4 pb-2">
                  <Txt variant="caption" tone="muted">
                    Add instruction blocks to your agent. Blocks are combined in order to form the system prompt. You
                    can{' '}
                    <Tooltip>
                      <TooltipTrigger term className="inline">
                        use variables
                      </TooltipTrigger>
                      <TooltipContent side="bottom" align="start" className="max-w-72">
                        <span>
                          Use <InlineCode>{'{{variableName}}'}</InlineCode> syntax to insert dynamic values into your
                          instruction blocks.
                        </span>
                      </TooltipContent>
                    </Tooltip>{' '}
                    as part of your instruction blocks.
                  </Txt>
                </div>

                {readOnly || isInstructionsLocked ? (
                  <ReadOnlyInstructions blocks={instructionBlocks} />
                ) : (
                  <InstructionBlocksPage />
                )}
              </div>
            </TabContent>

            <TabContent value="tools" flush>
              <div className="px-4 pb-4">
                <ToolsPage />
              </div>
            </TabContent>
          </Tabs>
        )}
      </ScrollArea>
    </div>
  );
}
