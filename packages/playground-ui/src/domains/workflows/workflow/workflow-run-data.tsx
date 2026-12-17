import { safeStringify } from '@mastra/core/utils/safe-stringify';
import { useState } from 'react';
import type { WorkflowRunStreamResult } from '../context/workflow-run-context';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { SectionDivider } from '@/ds/components/Section/section-divider';
import { Tabs, TabList, Tab, TabContent } from '@/ds/components/Tabs';
import { Txt } from '@/ds/components/Txt';
import { IconArrowUpWall } from '@/ds/icons/central/IconArrowUpWall';
import { IconArrowWallDown } from '@/ds/icons/central/IconArrowWallDown';
import { IconCodeBrackets } from '@/ds/icons/central/IconCodeBrackets';
import { IconServer1 } from '@/ds/icons/central/IconServer1';

type RunDataTab = 'input' | 'output' | 'execution';

function RunDataValue({ value }: { value: unknown }) {
  if (value === undefined) {
    return (
      <div className="p-4">
        <Txt variant="caption" tone="muted">
          No input recorded
        </Txt>
      </div>
    );
  }
  return (
    <CodeEditor
      value={safeStringify(value, 2)}
      editable={false}
      lineNumbers={false}
      variant="inset"
      className="max-h-72"
    />
  );
}

export function WorkflowRunData({ input, result }: { input: unknown; result: WorkflowRunStreamResult }) {
  const output = 'result' in result ? result.result : undefined;
  const hasOutput = output !== undefined;
  const [selectedTab, setSelectedTab] = useState<RunDataTab>();
  const tab = selectedTab ?? (hasOutput ? 'output' : 'input');

  return (
    <>
      <SectionDivider />
      <Collapsible data-testid="workflow-run-data">
        <CollapsibleTrigger variant="caption" tone="muted" inset="md" className="min-h-11">
          <IconServer1 aria-hidden tone="muted" className="size-icon-sm" />
          <span>Run data</span>
          <DisclosureChevron direction="right" className="ml-auto size-4" />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="px-4 pb-4">
            <Tabs defaultTab={tab} value={tab} onValueChange={setSelectedTab} className="min-w-0">
              <TabList variant="pill" className="mb-3">
                <Tab value="input">
                  <IconArrowWallDown aria-hidden className="size-icon-sm" />
                  Input
                </Tab>
                {hasOutput && (
                  <Tab value="output">
                    <IconArrowUpWall aria-hidden className="size-icon-sm" />
                    Output
                  </Tab>
                )}
                <Tab value="execution">
                  <IconCodeBrackets aria-hidden className="size-icon-sm" />
                  Execution
                </Tab>
              </TabList>
              <TabContent value="input" flush>
                <RunDataValue value={result.input !== undefined ? result.input : input} />
              </TabContent>
              {hasOutput && (
                <TabContent value="output" flush>
                  <RunDataValue value={output} />
                </TabContent>
              )}
              <TabContent value="execution" flush>
                <RunDataValue value={result} />
              </TabContent>
            </Tabs>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </>
  );
}
