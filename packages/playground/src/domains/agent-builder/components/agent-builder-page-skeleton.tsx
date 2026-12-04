import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { Breadcrumb, Crumb } from '@mastra/playground-ui/components/Breadcrumb';
import { Button } from '@mastra/playground-ui/components/Button';
import { Header } from '@mastra/playground-ui/components/Header';
import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { PageHeader } from '@mastra/playground-ui/components/PageHeader';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { Sidebar, SidebarProvider } from '@mastra/playground-ui/components/Sidebar';
import { SkeletonRows, SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { AgentIcon } from '@mastra/playground-ui/icons/AgentIcon';
import { IconArrowLeft } from '@mastra/playground-ui/icons/central/IconArrowLeft';
import { raisedSurfaceStyle } from '@mastra/playground-ui/primitives/raised-surface';
import { cn } from '@mastra/playground-ui/utils/cn';
import { Link, useLocation, useNavigate } from 'react-router';
import { AgentBuilderListSkeleton } from './agent-list/agent-builder-list';

/** The agent top bar (`EditTopBar` / `ViewTopBar`) with the agent's name still loading. */
const AgentTopBarSkeleton = () => (
  <Header className="h-10 min-h-10 gap-2 overflow-hidden px-2">
    <Breadcrumb label="Agent navigation" className="min-w-0 flex-1 overflow-hidden" listClassName="min-w-0">
      <Crumb as={Link} to="/agent-builder/agents">
        Agent list
      </Crumb>
      <Crumb as="span" isCurrent isLoading />
    </Breadcrumb>
  </Header>
);

/** The agent profile card (hero and tabs) while the agent loads. */
const AgentProfileSkeleton = () => (
  <div
    aria-hidden
    className={cn(raisedSurfaceStyle, 'grid h-full min-h-0 grid-rows-[auto_1fr] overflow-hidden rounded-3xl')}
  >
    <div className="flex items-center gap-4 px-4 pt-4 pb-3">
      <div className="shrink-0">
        <SkeletonText className="size-14 rounded-full" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <SkeletonText line="text-heading" className="w-40" />
        <SkeletonText className="w-64 max-w-full" />
      </div>
    </div>
    <div className="flex flex-col gap-4 px-4 pt-2">
      <div className="flex gap-4 border-b border-border pb-2">
        {['w-16', 'w-12', 'w-14', 'w-12'].map((width, index) => (
          <SkeletonText key={index} className={width} />
        ))}
      </div>
      <SkeletonRows label="Loading agent profile" rows={4} rowClassName="h-10 w-full" />
    </div>
  </div>
);

/**
 * `/agent-builder/agents/:id/edit` while the agent loads: `AgentBuilderEditLayout`'s grid (top bar, chat column,
 * profile column), with the top bar and profile as skeletons. Its own markup, so the live layout's test ids only
 * appear once the page is ready.
 */
export const AgentBuilderAgentEditSkeleton = () => (
  <div role="status" aria-label="Loading agent" className="grid h-full grid-rows-[auto_1fr]">
    <AgentTopBarSkeleton />
    <div className="flex min-h-0 min-w-0 flex-1 flex-col py-4 md:pb-10 lg:grid lg:grid-cols-[1fr_2fr] lg:grid-rows-1">
      <div className="size-full min-w-0 px-4 md:px-10" />
      <div className="min-w-0 flex-1 overflow-hidden px-4 md:px-10 lg:h-full lg:min-h-0 lg:flex-none lg:pr-10 lg:pl-0">
        <AgentProfileSkeleton />
      </div>
    </div>
  </div>
);

/** `/agent-builder/agents/:id/view` while the agent loads: `AgentBuilderViewLayout`'s column with its top bar as a skeleton. */
export const AgentBuilderAgentViewSkeleton = () => (
  <div role="status" aria-label="Loading agent" className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
    <AgentTopBarSkeleton />
  </div>
);

/** `/agent-builder/skills/:id/{edit,view}` while the skill loads: its header with the back button and a title skeleton. */
export const AgentBuilderSkillSkeleton = () => {
  const navigate = useNavigate();

  return (
    <div role="status" aria-label="Loading skill" className="flex h-full min-h-0 flex-col">
      <div className="flex min-w-0 items-center gap-2 bg-sidebar px-3 py-2 md:px-4 md:py-2">
        <Button
          size="icon-sm"
          variant="ghost"
          onClick={() => navigate('/agent-builder/skills', { viewTransition: true })}
          tooltip="Skills list"
        >
          <IconArrowLeft />
        </Button>
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <SkeletonText line="text-body" className="w-40" />
        </div>
      </div>
      <div className="min-h-0 flex-1 bg-sidebar" />
    </div>
  );
};

/** Pages without the builder sidebar: an agent's or skill's own page, and the create pages. */
const EDITION_PATH = /^\/agent-builder\/(agents|skills)\/[^/]+(?:\/(edit|view))?\/?$/;

/**
 * The Agent Builder while its auth and access checks resolve, in the layout of the route it opens on: an agent's or
 * skill's page draws that page's skeleton; every other page draws the builder's sidebar and a list page skeleton.
 */
export const AgentBuilderBootFrame = () => {
  const { pathname } = useLocation();
  const edition = EDITION_PATH.exec(pathname);

  if (edition) {
    const [, kind, mode] = edition;
    return (
      <div className="grid h-screen grid-cols-[minmax(0,1fr)] grid-rows-1 bg-sidebar">
        {kind === 'skills' && mode ? (
          <AgentBuilderSkillSkeleton />
        ) : mode === 'edit' ? (
          <AgentBuilderAgentEditSkeleton />
        ) : mode === 'view' ? (
          <AgentBuilderAgentViewSkeleton />
        ) : (
          <div role="status" aria-label="Loading agent builder" />
        )}
      </div>
    );
  }

  return (
    <div role="status" aria-label="Loading agent builder" className="h-screen bg-sidebar">
      <SidebarProvider>
        <div className="grid h-full grid-rows-1 md:grid-cols-[auto_1fr] md:divide-x md:divide-border">
          <div inert className="hidden md:block">
            <Sidebar className="h-full">
              <Sidebar.Header collapsedLogo={<LogoWithoutText className="size-6" />}>
                <span className="min-w-0 flex-1">
                  <Sidebar.Brand logo={<LogoWithoutText className="size-6" />} title="Mastra Studio" />
                </span>
                <Sidebar.Trigger />
              </Sidebar.Header>
              <Sidebar.Nav>
                <Sidebar.NavSection>
                  <Sidebar.NavList>
                    <Sidebar.NavLink
                      link={{ name: 'My agents', url: '/agent-builder/agents', icon: <AgentIcon /> }}
                      isActive={pathname === '/agent-builder' || pathname.startsWith('/agent-builder/agents')}
                    />
                  </Sidebar.NavList>
                  <Sidebar.NavSkeleton label="Loading navigation" rows={2} />
                </Sidebar.NavSection>
              </Sidebar.Nav>
            </Sidebar>
          </div>
          <div inert className="min-h-0 overflow-hidden">
            <PageLayout
              variant="page"
              actionRow={
                <ActionRow className="items-start">
                  <ActionRow.Start>
                    <PageHeader>
                      <PageHeader.Title isLoading />
                      <PageHeader.Description isLoading />
                    </PageHeader>
                  </ActionRow.Start>
                </ActionRow>
              }
            >
              <AgentBuilderListSkeleton />
            </PageLayout>
          </div>
        </div>
      </SidebarProvider>
    </div>
  );
};
