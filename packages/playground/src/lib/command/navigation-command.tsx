import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandItemText,
  CommandKeyHints,
  CommandList,
} from '@mastra/playground-ui/components/Command';
import { useMaybeSidebarState } from '@mastra/playground-ui/components/Sidebar';
import { AgentIcon } from '@mastra/playground-ui/icons/AgentIcon';
import { IconChip } from '@mastra/playground-ui/icons/central/IconChip';
import { IconEyeOpen } from '@mastra/playground-ui/icons/central/IconEyeOpen';
import { IconGauge } from '@mastra/playground-ui/icons/central/IconGauge';
import { IconPackage } from '@mastra/playground-ui/icons/central/IconPackage';
import { IconSidebarSimpleLeftWide } from '@mastra/playground-ui/icons/central/IconSidebarSimpleLeftWide';
import { McpServerIcon } from '@mastra/playground-ui/icons/McpServerIcon';
import { ToolsIcon } from '@mastra/playground-ui/icons/ToolsIcon';

import { WorkflowIcon } from '@mastra/playground-ui/icons/WorkflowIcon';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { useAgents } from '@mastra/react/hooks/agents';
import { useMCPServers } from '@mastra/react/hooks/mcps';
import { useProcessors } from '@mastra/react/hooks/processors';
import { useTools } from '@mastra/react/hooks/tools';
import { useWorkflows } from '@mastra/react/hooks/workflows';
import React from 'react';
import { useNavigationCommand } from './use-navigation-command';
import { usePermissions } from '@/domains/auth/hooks/use-permissions';
import { getPermissionForRoute, hasRoutePermission } from '@/domains/auth/route-permissions';
import { useIsCmsAvailable } from '@/domains/cms/hooks/use-is-cms-available';
import { useScorers } from '@/domains/scores/hooks/use-scorers';
import { useMastraPlatform } from '@/lib/mastra-platform';
import { bottomNav, mainNav } from '@/lib/nav/nav-items';
import type { NavItem } from '@/lib/nav/nav-items';

/**
 * One result row. `value` names the row (cmdk keeps it unique) and ranks highest; `keywords` are
 * extra words that still find the row, ranked below a match in its name.
 */
const ResultItem = ({
  value,
  keywords,
  icon,
  title,
  description,
  onSelect,
}: {
  value: string;
  keywords?: string[];
  icon: React.ReactNode;
  title: string;
  description: string;
  onSelect: () => void;
}) => (
  <CommandItem value={value} keywords={keywords} onSelect={onSelect}>
    {icon}
    <CommandItemText title={title} description={description} />
  </CommandItem>
);

function getTracesEntityPath(entity: string) {
  return `/traces?entity=${encodeURIComponent(entity)}`;
}

type NavigationSection = {
  key: string;
  title: string;
  items: NavItem[];
};

type NavigationPaths = ReturnType<typeof useLinkComponent>['paths'];
type SidebarContextValue = NonNullable<ReturnType<typeof useMaybeSidebarState>>;
type HandleSelect = (path: string) => void;
type AgentEntry = [string, { name: string }];
type WorkflowEntry = [string, { name: string }];
type ToolEntry = [string, { id: string }];
type ProcessorEntry = {
  id: string;
  name?: string;
  isWorkflow?: boolean;
};
type McpServerEntry = {
  id: string;
  name: string;
};
type ScorerEntry = [
  string,
  {
    scorer?: {
      config?: {
        id?: string;
        name?: string;
      };
    };
  },
];

const CommandResults = ({
  sidebar,
  closeCommand,
}: {
  sidebar: SidebarContextValue | null;
  closeCommand: () => void;
}) => {
  if (!sidebar) return null;

  return (
    <CommandGroup heading="Commands">
      <ResultItem
        value="Toggle sidebar"
        keywords={['collapse', 'expand', 'layout', 'panel']}
        onSelect={() => {
          sidebar.toggleSidebar();
          closeCommand();
        }}
        icon={<IconSidebarSimpleLeftWide />}
        title="Toggle sidebar"
        description="Studio layout"
      />
    </CommandGroup>
  );
};

const PathSectionResults = ({
  sections,
  handleSelect,
}: {
  sections: NavigationSection[];
  handleSelect: HandleSelect;
}) => (
  <>
    {sections.map(section => (
      <CommandGroup key={section.key} heading={section.title}>
        {section.items.map(item => {
          const Icon = item.Icon;
          return (
            <ResultItem
              key={item.url}
              value={`${item.name} ${item.url}`}
              keywords={[section.title, 'path', 'route', 'navigate']}
              onSelect={() => handleSelect(item.url)}
              icon={<Icon />}
              title={item.name}
              description={item.url}
            />
          );
        })}
      </CommandGroup>
    ))}
  </>
);

const AgentResults = ({
  entries,
  paths,
  handleSelect,
}: {
  entries: AgentEntry[];
  paths: NavigationPaths;
  handleSelect: HandleSelect;
}) => {
  if (entries.length === 0) return null;

  return (
    <CommandGroup heading="Agents">
      {entries.map(([id, agent]) => (
        <ResultItem
          key={id}
          value={`${agent.name} ${id} agent`}
          keywords={['chat', 'conversation', 'thread', paths.agentLink(id)]}
          onSelect={() => handleSelect(paths.agentLink(id))}
          icon={<AgentIcon />}
          title={agent.name}
          description="Agent chat"
        />
      ))}
    </CommandGroup>
  );
};

const WorkflowResults = ({
  entries,
  paths,
  handleSelect,
}: {
  entries: WorkflowEntry[];
  paths: NavigationPaths;
  handleSelect: HandleSelect;
}) => {
  if (entries.length === 0) return null;

  return (
    <CommandGroup heading="Workflows">
      {entries.map(([id, workflow]) => (
        <ResultItem
          key={id}
          value={`${workflow.name} ${id} workflow`}
          keywords={['graph', 'view', paths.workflowLink(id)]}
          onSelect={() => handleSelect(paths.workflowLink(id))}
          icon={<WorkflowIcon />}
          title={workflow.name}
          description="Workflow graph"
        />
      ))}
    </CommandGroup>
  );
};

const ToolResults = ({
  entries,
  paths,
  handleSelect,
}: {
  entries: ToolEntry[];
  paths: NavigationPaths;
  handleSelect: HandleSelect;
}) => {
  if (entries.length === 0) return null;

  return (
    <CommandGroup heading="Tools">
      {entries.map(([id, tool]) => (
        <ResultItem
          key={id}
          value={`${tool.id} ${id} tool`}
          keywords={[paths.toolLink(id)]}
          onSelect={() => handleSelect(paths.toolLink(id))}
          icon={<ToolsIcon />}
          title={tool.id}
          description="Tool definition"
        />
      ))}
    </CommandGroup>
  );
};

const ProcessorResults = ({
  entries,
  paths,
  handleSelect,
}: {
  entries: ProcessorEntry[];
  paths: NavigationPaths;
  handleSelect: HandleSelect;
}) => {
  if (entries.length === 0) return null;

  return (
    <CommandGroup heading="Processors">
      {entries.map(processor => {
        const displayName = processor.name || processor.id;
        const targetPath = processor.isWorkflow
          ? paths.workflowLink(processor.id) + '/graph'
          : paths.processorLink(processor.id);
        return (
          <ResultItem
            key={processor.id}
            value={`${displayName} ${processor.id} processor`}
            keywords={[targetPath]}
            onSelect={() => handleSelect(targetPath)}
            icon={<IconChip />}
            title={displayName}
            description={processor.isWorkflow ? 'Workflow processor' : 'Processor'}
          />
        );
      })}
    </CommandGroup>
  );
};

const McpServerResults = ({
  entries,
  paths,
  handleSelect,
}: {
  entries: McpServerEntry[];
  paths: NavigationPaths;
  handleSelect: HandleSelect;
}) => {
  if (entries.length === 0) return null;

  return (
    <CommandGroup heading="MCP Servers">
      {entries.map(server => (
        <ResultItem
          key={server.id}
          value={`${server.name} ${server.id} mcp server`}
          keywords={[paths.mcpServerLink(server.id)]}
          onSelect={() => handleSelect(paths.mcpServerLink(server.id))}
          icon={<McpServerIcon />}
          title={server.name}
          description="MCP server"
        />
      ))}
    </CommandGroup>
  );
};

const ObservabilityResults = ({
  agentEntries,
  workflowEntries,
  handleSelect,
}: {
  agentEntries: AgentEntry[];
  workflowEntries: WorkflowEntry[];
  handleSelect: HandleSelect;
}) => (
  <>
    <CommandGroup heading="Observability">
      <ResultItem
        value="Traces /traces"
        keywords={['observability', 'telemetry', 'signals']}
        onSelect={() => handleSelect('/traces')}
        icon={<IconEyeOpen />}
        title="Traces"
        description="Runtime traces"
      />
      <ResultItem
        value="Metrics /metrics"
        keywords={['usage', 'latency', 'performance', 'tokens']}
        onSelect={() => handleSelect('/metrics')}
        icon={<IconGauge />}
        title="Metrics"
        description="Runtime metrics"
      />
      <ResultItem
        value="Logs /logs"
        keywords={['events', 'runtime']}
        onSelect={() => handleSelect('/logs')}
        icon={<IconEyeOpen />}
        title="Logs"
        description="Runtime logs"
      />
    </CommandGroup>

    {agentEntries.length > 0 && (
      <CommandGroup heading="Agent Traces">
        {agentEntries.map(([id, agent]) => (
          <ResultItem
            key={id}
            value={`${agent.name} ${id} agent traces`}
            keywords={['observability', 'telemetry']}
            onSelect={() => handleSelect(getTracesEntityPath(id))}
            icon={<IconEyeOpen />}
            title={agent.name}
            description="Agent traces"
          />
        ))}
      </CommandGroup>
    )}

    {workflowEntries.length > 0 && (
      <CommandGroup heading="Workflow Traces">
        {workflowEntries.map(([id, workflow]) => (
          <ResultItem
            key={id}
            value={`${workflow.name} ${id} workflow traces`}
            keywords={['observability', 'telemetry']}
            onSelect={() => handleSelect(getTracesEntityPath(workflow.name))}
            icon={<IconEyeOpen />}
            title={workflow.name}
            description="Workflow traces"
          />
        ))}
      </CommandGroup>
    )}
  </>
);

const EvaluationResults = ({
  entries,
  paths,
  handleSelect,
}: {
  entries: ScorerEntry[];
  paths: NavigationPaths;
  handleSelect: HandleSelect;
}) => {
  if (entries.length === 0) return null;

  return (
    <CommandGroup heading="Scorers">
      {entries.map(([id, scorer]) => {
        const name = scorer.scorer?.config?.name || scorer.scorer?.config?.id || id;
        return (
          <ResultItem
            key={id}
            value={`${name} ${id} scorer`}
            keywords={['score', 'evaluation', paths.scorerLink(id)]}
            onSelect={() => handleSelect(paths.scorerLink(id))}
            icon={<IconGauge />}
            title={name}
            description="Evaluation scorer"
          />
        );
      })}
    </CommandGroup>
  );
};

export const NavigationCommand = () => {
  const { open, setOpen } = useNavigationCommand();
  const { navigate, paths } = useLinkComponent();
  const { isMastraPlatform } = useMastraPlatform();
  const sidebar = useMaybeSidebarState();

  const { data: agents = {} } = useAgents();
  const { data: workflows = {} } = useWorkflows();
  const { data: tools = {} } = useTools();
  const { data: processors = {} } = useProcessors();
  const { data: mcpServers = [] } = useMCPServers();
  const { data: scorers = {} } = useScorers();
  const { isCmsAvailable, isLoading: isCmsLoading } = useIsCmsAvailable();
  const { hasPermission, hasAnyPermission, isLoading: isPermissionsLoading } = usePermissions();

  const closeCommand = () => setOpen(false);

  const handleSelect = (path: string) => {
    navigate(path);
    closeCommand();
  };

  const filterNavItem = React.useCallback(
    (item: NavItem) => {
      if (item.hidden) return false;
      if (item.url === '/prompts' && !isCmsAvailable && !isCmsLoading) return false;
      if (isMastraPlatform && !item.isOnMastraPlatform) return false;

      const requiredPermission = getPermissionForRoute(item.url);
      if (isPermissionsLoading && requiredPermission && requiredPermission !== 'public') return false;

      return hasRoutePermission(requiredPermission, hasPermission, hasAnyPermission);
    },
    [hasAnyPermission, hasPermission, isCmsAvailable, isCmsLoading, isMastraPlatform, isPermissionsLoading],
  );

  const agentEntries = Object.entries(agents);
  const workflowEntries = Object.entries(workflows);
  const toolEntries = Object.entries(tools);
  const processorEntries = Object.values(processors).filter(p => p.phases && p.phases.length > 0);
  const scorerEntries = Object.entries(scorers);

  const navigationSections = React.useMemo(() => {
    const sections: NavigationSection[] = [];
    for (const section of mainNav) {
      const items = section.items.filter(filterNavItem);
      if (items.length > 0) sections.push({ key: section.key, title: section.title, items });
    }

    const studioItems: NavItem[] = [
      ...bottomNav.filter(filterNavItem),
      ...(!isMastraPlatform
        ? [
            {
              name: 'Templates',
              url: '/templates',
              Icon: IconPackage,
              isOnMastraPlatform: false,
            },
          ]
        : []),
    ];

    if (studioItems.length === 0) return sections;
    return [...sections, { key: 'studio', title: 'Studio', items: studioItems }];
  }, [filterNavItem, isMastraPlatform]);

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      variant="inset"
      size="lg"
      showOverlay
      footer={<CommandKeyHints />}
      title="Mastra Studio Search"
      description="Search Studio routes and runtime entities"
      commandLabel="Search Studio, agents, workflows, tools, paths"
    >
      <CommandInput placeholder="Search Studio, agents, workflows, tools, paths" />
      <CommandList scrollArea scrollAreaViewportClassName="max-h-dropdown">
        <CommandEmpty>No matching results.</CommandEmpty>
        <PathSectionResults sections={navigationSections} handleSelect={handleSelect} />
        <AgentResults entries={agentEntries} paths={paths} handleSelect={handleSelect} />
        <WorkflowResults entries={workflowEntries} paths={paths} handleSelect={handleSelect} />
        <ToolResults entries={toolEntries} paths={paths} handleSelect={handleSelect} />
        <ProcessorResults entries={processorEntries} paths={paths} handleSelect={handleSelect} />
        <McpServerResults entries={mcpServers} paths={paths} handleSelect={handleSelect} />
        <ObservabilityResults
          agentEntries={agentEntries}
          workflowEntries={workflowEntries}
          handleSelect={handleSelect}
        />
        <EvaluationResults entries={scorerEntries} paths={paths} handleSelect={handleSelect} />
        <CommandResults sidebar={sidebar} closeCommand={closeCommand} />
      </CommandList>
    </CommandDialog>
  );
};
