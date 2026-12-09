import { TextAndIcon } from '@mastra/playground-ui/components/Text';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { AgentIcon } from '@mastra/playground-ui/icons/AgentIcon';
import { GithubIcon } from '@mastra/playground-ui/icons/GithubIcon';
import { McpServerIcon } from '@mastra/playground-ui/icons/McpServerIcon';
import { ToolsIcon } from '@mastra/playground-ui/icons/ToolsIcon';
import { WorkflowIcon } from '@mastra/playground-ui/icons/WorkflowIcon';
import { raisedSurfaceStyle, surfaceGroupStateLayerStyle } from '@mastra/playground-ui/primitives/raised-surface';
import { controlStateColorTransition } from '@mastra/playground-ui/primitives/transitions';
import { quietTextHoverInGroup } from '@mastra/playground-ui/primitives/typography';
import { cn } from '@mastra/playground-ui/utils/cn';
import { NetworkIcon } from 'lucide-react';
import { getRepoName } from './get-repo-name';

type Template = {
  slug: string;
  title: string;
  description: string;
  imageURL?: string;
  githubUrl: string;
  tags: string[];
  agents?: string[];
  tools?: string[];
  networks?: string[];
  workflows?: string[];
  mcp?: string[];
  supportedProviders: string[];
};

type TemplatesListProps = {
  templates: Template[];
  linkComponent?: React.ElementType;
  className?: string;
  isLoading?: boolean;
};

export function TemplatesList({ templates, linkComponent, className, isLoading }: TemplatesListProps) {
  const LinkComponent = linkComponent || 'a';

  if (isLoading) {
    return (
      <div className={cn('grid gap-y-4', className)}>
        {Array.from({ length: 5 }).map((_, index) => (
          <div key={index} className="h-16 animate-pulse rounded-lg bg-card" />
        ))}
      </div>
    );
  }

  return (
    <div className={cn('grid gap-y-4', className)}>
      {templates.map(template => {
        const hasMetaInfo =
          template?.agents || template?.tools || template?.networks || template?.workflows || template?.mcp;

        return (
          <article
            className={cn(
              raisedSurfaceStyle,
              'grid w-full grid-cols-[1fr_auto] overflow-hidden rounded-lg state-layer',
            )}
            key={template.slug}
          >
            <LinkComponent
              to={`/templates/${template.slug}`}
              className={cn('group grid', {
                'grid-cols-[8rem_1fr] lg:grid-cols-[12rem_1fr]': template.imageURL,
              })}
            >
              {template.imageURL && (
                <div className="overflow-hidden">
                  <div
                    className="thumb transition-scale h-full w-full bg-cover duration-150"
                    style={{
                      backgroundImage: `url(${template.imageURL})`,
                    }}
                  />
                </div>
              )}
              <div className="grid w-full gap-0.5 px-4 py-3">
                <Txt as="h2" tone="ink">
                  {template.title}
                </Txt>
                <Txt quiet="group">{template.description}</Txt>
                <div className="mt-3 hidden flex-wrap items-center gap-x-8 gap-y-4 2xl:flex">
                  {hasMetaInfo && (
                    <ul className="m-0 flex list-none gap-4 p-0">
                      {template?.agents && template.agents.length > 0 && (
                        <li>
                          <TextAndIcon variant="body">
                            <AgentIcon /> {template.agents.length}
                          </TextAndIcon>
                        </li>
                      )}
                      {template?.tools && template.tools.length > 0 && (
                        <li>
                          <TextAndIcon variant="body">
                            <ToolsIcon /> {template.tools.length}
                          </TextAndIcon>
                        </li>
                      )}
                      {template?.networks && template.networks.length > 0 && (
                        <li>
                          <TextAndIcon variant="body">
                            <NetworkIcon /> {template.networks.length}
                          </TextAndIcon>
                        </li>
                      )}
                      {template?.workflows && template.workflows.length > 0 && (
                        <li>
                          <TextAndIcon variant="body">
                            <WorkflowIcon /> {template.workflows.length}
                          </TextAndIcon>
                        </li>
                      )}
                      {template?.mcp && template.mcp.length > 0 && (
                        <li>
                          <TextAndIcon variant="body">
                            <McpServerIcon /> {template.mcp.length}
                          </TextAndIcon>
                        </li>
                      )}
                    </ul>
                  )}
                  <div className="flex items-center gap-4">
                    {template.supportedProviders.map(provider => (
                      <Txt tone="muted" as="span" variant="body" key={provider}>
                        {provider}
                      </Txt>
                    ))}
                  </div>
                </div>
              </div>
            </LinkComponent>
            <a
              href={template.githubUrl}
              className={cn('group ml-auto hidden items-center gap-2 pr-4', 'lg:flex')}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Txt as="span" variant="body">
                <span
                  className={cn(
                    'flex items-center gap-2 rounded bg-nested px-2 py-1',
                    surfaceGroupStateLayerStyle,
                    quietTextHoverInGroup,
                    controlStateColorTransition,
                  )}
                >
                  <GithubIcon /> {getRepoName(template.githubUrl)}
                </span>
              </Txt>
            </a>
          </article>
        );
      })}
    </div>
  );
}
