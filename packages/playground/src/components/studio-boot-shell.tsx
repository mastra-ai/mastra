import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { AppShellSkeleton } from '@mastra/playground-ui/new/layout/app-shell';

/** Studio's shell while it boots (config, permissions): the real frame and brand, the nav as skeleton rows. */
export function StudioBootShell() {
  return (
    <div className="h-screen bg-sidebar">
      <AppShellSkeleton
        label="Loading Studio"
        brand={<Sidebar.Brand logo={<LogoWithoutText className="size-6" />} title="Mastra Studio" />}
        collapsedLogo={<LogoWithoutText className="size-6" />}
        navRows={10}
      />
    </div>
  );
}
