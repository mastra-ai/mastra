import { Button } from '@mastra/playground-ui/components/Button';
import { CodeBlock } from '@mastra/playground-ui/components/CodeBlock';
import { CopyField } from '@mastra/playground-ui/components/CopyField';
import { InlineCode } from '@mastra/playground-ui/components/InlineCode';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { PageHeader } from '@mastra/playground-ui/components/PageHeader';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { Skeleton } from '@mastra/playground-ui/components/Skeleton';
import { Tab, TabContent, TabList, Tabs } from '@mastra/playground-ui/components/Tabs';
import { Txt } from '@mastra/playground-ui/components/Txt';
import type { ReactNode } from 'react';

import { useFactoryAuth } from '../../hooks/useFactoryAuth';
import { useMcpSetup } from '../../hooks/useMcpSetup';
import type { McpSetup, McpToolInfo } from '../../hooks/useMcpSetup';
import { useSidebarHeaderSlots } from '../domains/chat/components/useSidebarHeaderSlots';
import { mcpClientSetups } from '../domains/mcp/services/mcpClientSetups';

const TITLE = 'Connect the MCP server';

/** How to connect an MCP client (Claude, ChatGPT, Cursor, …) to this Factory, and what it can then do. */
export function McpPage() {
  const slots = useSidebarHeaderSlots();
  const setup = useMcpSetup();

  return (
    <PageLayout
      variant="settings"
      {...slots}
      header={
        <PageHeader>
          <PageHeader.Title>{TITLE}</PageHeader.Title>
        </PageHeader>
      }
    >
      <div className="flex flex-col gap-6">
        <Txt as="p" tone="muted">
          Connect an AI assistant to this Factory to list, file and move work items, start and message agent sessions,
          and answer approvals from your own tools.
        </Txt>
        {setup.isPending ? (
          <Skeleton aria-label="Loading the MCP server" className="h-40 w-full motion-reduce:before:animate-none" />
        ) : setup.isError ? (
          <Notice
            variant="destructive"
            role="alert"
            action={
              <Button variant="ghost" size="sm" onClick={() => void setup.refetch()}>
                Retry
              </Button>
            }
          >
            <Notice.Message>Couldn&apos;t load this Factory&apos;s MCP server.</Notice.Message>
          </Notice>
        ) : (
          <McpSetupContent setup={setup.data} />
        )}
      </div>
    </PageLayout>
  );
}

function PageSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <Txt as="h2" variant="subheading">
        {title}
      </Txt>
      {children}
    </section>
  );
}

function McpSetupContent({ setup }: { setup: McpSetup }) {
  const clients = mcpClientSetups(setup.url);
  const readOnly = useFactoryAuth().data?.user?.access === 'read';

  return (
    <>
      <PageSection title="Server URL">
        <CopyField label="MCP server URL" value={setup.url} />
      </PageSection>

      <PageSection title="Set up your client">
        <Tabs defaultTab={clients[0]?.id ?? ''} layout="flow">
          <TabList>
            {clients.map(client => (
              <Tab key={client.id} value={client.id}>
                {client.label}
              </Tab>
            ))}
          </TabList>
          {clients.map(client => (
            <TabContent key={client.id} value={client.id}>
              <div className="flex flex-col gap-3 pt-3">
                <ol className="flex list-decimal flex-col gap-1 pl-4">
                  {client.steps.map(step => (
                    <li key={step}>
                      <Txt as="span">{step}</Txt>
                    </li>
                  ))}
                </ol>
                <CodeBlock code={client.snippet.code} lang={client.snippet.lang} copyTooltip="Copy" />
              </div>
            </TabContent>
          ))}
        </Tabs>
      </PageSection>

      <PageSection title="Signing in">
        <Txt as="p">
          Your client opens a browser so you can sign in with the account you use for this Factory. Every call it makes
          then runs as you, with your access: people who can only read get the lookup tools.
        </Txt>
        <Txt as="p">
          A client that can&apos;t sign in can send a token the Factory accepts instead, such as a Mastra Platform API
          key with the <InlineCode>factory:read</InlineCode> or <InlineCode>factory:write</InlineCode> scope, in an{' '}
          <InlineCode>Authorization: Bearer &lt;token&gt;</InlineCode> header.
        </Txt>
      </PageSection>

      <PageSection title="What it can do">
        {readOnly && (
          <Notice variant="info">
            <Notice.Message>
              Your access to this Factory is read-only, so your client gets the lookup tools only.
            </Notice.Message>
          </Notice>
        )}
        <ToolGroup title="Look up" tools={setup.tools.filter(tool => tool.readOnly)} />
        <ToolGroup title="Make changes" tools={setup.tools.filter(tool => !tool.readOnly)} />
      </PageSection>
    </>
  );
}

function ToolGroup({ title, tools }: { title: string; tools: McpToolInfo[] }) {
  if (tools.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <Txt as="h3" variant="eyebrow" tone="muted">
        {title}
      </Txt>
      <ul aria-label={title} className="flex flex-col gap-1.5">
        {tools.map(tool => (
          <li key={tool.name} className="flex flex-wrap items-baseline gap-x-2">
            <Txt as="span">{tool.title}</Txt>
            <Txt as="span" variant="caption" tone="muted" font="mono">
              {tool.name}
            </Txt>
          </li>
        ))}
      </ul>
    </div>
  );
}
