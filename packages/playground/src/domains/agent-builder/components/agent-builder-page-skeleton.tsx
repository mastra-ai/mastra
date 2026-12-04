import { Breadcrumb, Crumb } from '@mastra/playground-ui/components/Breadcrumb';
import { Button } from '@mastra/playground-ui/components/Button';
import { Header } from '@mastra/playground-ui/components/Header';
import { SkeletonRows, SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { IconArrowLeft } from '@mastra/playground-ui/icons/central/IconArrowLeft';
import { raisedSurfaceStyle } from '@mastra/playground-ui/primitives/raised-surface';
import { cn } from '@mastra/playground-ui/utils/cn';
import { Link, useNavigate } from 'react-router';

/**
 * The Agent Builder before its access check resolves: the app background the builder layouts paint, with nothing in
 * it yet. The child layout (sidebar or edition frame) draws its own skeleton once it renders.
 */
export const AgentBuilderBootFrame = () => (
  <div role="status" aria-label="Loading agent builder" className="h-screen bg-sidebar" />
);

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

export interface AgentBuilderAgentEditSkeletonProps {
  /** A starter message opens the builder centered on the chat, without the profile column. */
  centered?: boolean;
}

/**
 * `/agent-builder/agents/:id/edit` while the agent loads: `AgentBuilderEditLayout`'s grid (top bar, chat column,
 * profile column), with the top bar and profile as skeletons. Its own markup, so the live layout's test ids only
 * appear once the page is ready.
 */
export const AgentBuilderAgentEditSkeleton = ({ centered = false }: AgentBuilderAgentEditSkeletonProps) => (
  <div role="status" aria-label="Loading agent" className="grid h-full grid-rows-[auto_1fr]">
    <AgentTopBarSkeleton />
    <div
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col py-4 md:pb-10',
        !centered && 'lg:grid lg:grid-cols-[1fr_2fr] lg:grid-rows-1',
      )}
    >
      <div className={cn('size-full min-w-0 px-4 md:px-10', centered && 'lg:mx-auto lg:max-w-[80ch]')} />
      {centered ? null : (
        <div className="min-w-0 flex-1 overflow-hidden px-4 md:px-10 lg:h-full lg:min-h-0 lg:flex-none lg:pr-10 lg:pl-0">
          <AgentProfileSkeleton />
        </div>
      )}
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
