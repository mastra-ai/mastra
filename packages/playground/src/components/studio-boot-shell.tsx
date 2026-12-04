import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { AppShellSkeleton } from '@mastra/playground-ui/new/layout/app-shell';

/**
 * Studio's shell while it boots (config, permissions): the real frame, brand and toggle. The nav is skeleton rows:
 * which items show depends on the user's permissions, which aren't known yet.
 */
export function StudioBootShell() {
  return (
    <div className="h-screen bg-sidebar">
      <AppShellSkeleton
        label="Loading Studio"
        header={
          <Sidebar.Header collapsedLogo={<LogoWithoutText className="size-6" />}>
            <Sidebar.Brand logo={<LogoWithoutText className="size-6" />} title="Mastra Studio" />
            <Sidebar.Trigger />
          </Sidebar.Header>
        }
        nav={<Sidebar.NavSkeleton label="Loading Studio" rows={10} />}
        footer={<Sidebar.NavSkeleton label="Loading Studio" rows={3} />}
      />
    </div>
  );
}
