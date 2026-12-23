import type { StoredSkillResponse } from '@mastra/client-js';
import { Tab, TabContent, TabList, Tabs } from '@mastra/playground-ui/components/Tabs';
import { useAllProviderTools } from '@mastra/react/hooks/tool-providers';
import type { CSSProperties } from 'react';
import { useAgentColor } from '../../../contexts/agent-color-context';
import { useBuilderPaneGates } from '../../../hooks/use-builder-pane-gates';
import type { AgentTool } from '../../../types/agent-tool';
import { Browser } from './browser';
import { Instructions } from './instructions';
import { Integrations } from './integrations';
import { Models } from './models';
import { Skills } from './skills';
import { Tools } from './tools';

export interface AgentProfileTabsProps {
  agentId: string;
  availableAgentTools: AgentTool[];
  availableSkills: StoredSkillResponse[];
  disabled?: boolean;
  fallbackInstructions?: string;
}

/**
 * Tabbed configuration panel for the agent profile. The tab list and its
 * matching panels are intentionally declared side-by-side here so the
 * tab → panel mapping is greppable in a single file.
 */
export const AgentProfileTabs = ({
  agentId,
  availableAgentTools,
  availableSkills,
  disabled = false,
  fallbackInstructions,
}: AgentProfileTabsProps) => {
  const agentColor = useAgentColor();

  const tabListStyle = { '--tab-indicator-color': agentColor.background } as CSSProperties;

  // Cache-only re-read: the Tools pane issues the same queries, so React Query
  // dedupes the network requests. Treat "still loading" as "tools may exist"
  // so the tab isn't hidden prematurely.
  const { isLoading: isIntegrationToolsLoading } = useAllProviderTools();
  const gates = useBuilderPaneGates({
    hasAgentTools: availableAgentTools.length > 0 || isIntegrationToolsLoading,
    hasSkills: availableSkills.length > 0,
  });

  const modelTabEnabled = gates.model;
  const toolsTabEnabled = gates.tools;
  const skillsTabEnabled = gates.skills;
  const browserTabEnabled = gates.browser;
  const integrationsTabEnabled = gates.integrations;

  // Panels are flush: the Model/Tools tabs use a two-pane layout whose left filter pane must run
  // the full height of the panel, so they manage their own vertical spacing. The other panes sit
  // inside this 16px band.
  const paneClassName = 'py-4';
  const isEditable = !disabled;

  const defaultTab = modelTabEnabled ? 'model' : toolsTabEnabled ? 'tools' : 'instructions';

  return (
    <div className="h-full min-h-0 overflow-hidden" data-testid="agent-profile-tabs">
      <Tabs defaultTab={defaultTab} layout="fill" className="h-full min-h-0">
        <TabList sticky className="mx-4" style={tabListStyle}>
          {modelTabEnabled && <Tab value="model">Model</Tab>}
          {toolsTabEnabled && <Tab value="tools">Tools</Tab>}
          <Tab value="instructions">Instructions</Tab>
          {skillsTabEnabled && <Tab value="skills">Skills</Tab>}
          {browserTabEnabled && <Tab value="browser">Browser</Tab>}
          {integrationsTabEnabled && <Tab value="integrations">Integrations</Tab>}
        </TabList>

        <div className="h-full min-h-0 overflow-y-auto">
          {modelTabEnabled && (
            <TabContent value="model" flush>
              <Models editable={isEditable} />
            </TabContent>
          )}

          {toolsTabEnabled && (
            <TabContent value="tools" flush>
              <Tools availableAgentTools={availableAgentTools} editable={isEditable} />
            </TabContent>
          )}

          <TabContent value="instructions" flush>
            <div className={paneClassName}>
              <Instructions editable={isEditable} fallbackPrompt={fallbackInstructions} />
            </div>
          </TabContent>

          {skillsTabEnabled && (
            <TabContent value="skills" flush>
              <div className={paneClassName}>
                <Skills availableSkills={availableSkills} editable={isEditable} />
              </div>
            </TabContent>
          )}

          {browserTabEnabled && (
            <TabContent value="browser" flush>
              <div className={paneClassName}>
                <Browser editable={isEditable} />
              </div>
            </TabContent>
          )}

          {integrationsTabEnabled && (
            <TabContent value="integrations" flush>
              <div className={paneClassName}>
                <Integrations agentId={agentId} editable={isEditable} />
              </div>
            </TabContent>
          )}
        </div>
      </Tabs>
    </div>
  );
};
