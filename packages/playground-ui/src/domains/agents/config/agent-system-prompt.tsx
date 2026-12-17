import { useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from '../../../ds/components/Button';
import { Code } from '../../../ds/components/Code';
import { CopyButton } from '../../../ds/components/CopyButton';
import { MarkdownRenderer } from '../../../ds/components/MarkdownRenderer';
import { Tab, TabContent, TabList, Tabs } from '../../../ds/components/Tabs';
import { Txt } from '../../../ds/components/Txt';
import { IconFileText } from '../../../ds/icons/central/IconFileText';
import { IconLinebreak } from '../../../ds/icons/central/IconLinebreak';
import { AgentMetadataSection } from './agent-metadata-section';
import { normalizePromptIndentation } from './normalize-prompt-indentation';

// A touch target stays 44px even though the list is the small rung.
const promptTabClassName = 'pointer-coarse:min-h-11 pointer-coarse:min-w-11';

export function AgentSystemPrompt({ instructions, children }: { instructions: string; children?: ReactNode }) {
  const [activeTab, setActiveTab] = useState('read');
  const [wrapSource, setWrapSource] = useState(true);

  const hasInstructions = Boolean(instructions.trim());

  return (
    <Tabs defaultTab="read" value={activeTab} onValueChange={setActiveTab} layout="flow" className="min-w-0">
      <AgentMetadataSection
        title="System Prompt"
        accent="pink"
        icon={<IconFileText />}
        actions={
          hasInstructions && (
            <div className="shrink-0">
              <TabList variant="pill-ghost" size="sm">
                <Tab value="read" className={promptTabClassName}>
                  Read
                </Tab>
                <Tab value="source" className={promptTabClassName}>
                  Source
                </Tab>
              </TabList>
            </div>
          )
        }
      >
        {hasInstructions ? (
          <div className="group/prompt relative min-w-0 pointer-coarse:pt-12">
            <div className="absolute top-0 right-0 z-10 flex items-center gap-1 rounded-md bg-background opacity-0 group-focus-within/prompt:opacity-100 group-hover/prompt:opacity-100 pointer-coarse:opacity-100">
              {activeTab === 'source' && (
                <Button
                  variant={wrapSource ? 'subtle' : 'ghost'}
                  size="icon-sm"
                  aria-label="Wrap lines"
                  aria-pressed={wrapSource}
                  tooltip="Wrap lines"
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  onClick={() => setWrapSource(wrapped => !wrapped)}
                >
                  <IconLinebreak />
                </Button>
              )}
              <CopyButton
                content={instructions}
                tooltip="Copy system prompt"
                variant="ghost"
                size="icon-sm"
                className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
              />
            </div>
            <TabContent value="read" flush>
              <MarkdownRenderer>{normalizePromptIndentation(instructions)}</MarkdownRenderer>
            </TabContent>
            <TabContent value="source" flush>
              <Code
                code={instructions}
                lang="markdown"
                role="region"
                aria-label="System prompt source"
                tabIndex={0}
                size="caption"
                tone="ink"
                overflow={wrapSource ? 'wrap' : 'scroll'}
                className="min-w-0"
              />
            </TabContent>
          </div>
        ) : (
          <Txt variant="caption" tone="muted">
            No system prompt configured
          </Txt>
        )}
        {children}
      </AgentMetadataSection>
    </Tabs>
  );
}
