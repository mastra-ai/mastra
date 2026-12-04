import { Header } from '@mastra/playground-ui/components/Header';
import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { AppShellSkeleton } from '@mastra/playground-ui/new/layout/app-shell';
import { mainNav } from '@/lib/nav/nav-items';

const LABEL = 'Loading Studio';

/**
 * Studio's shell while it boots (config, permissions): the real frame, brand, search, toggle and section titles, so
 * nothing moves when the app takes over. The nav rows are skeletons: which items show depends on the user's
 * permissions, which aren't known yet.
 */
export function StudioBootShell() {
  return (
    <div className="h-screen bg-sidebar">
      <AppShellSkeleton
        label={LABEL}
        header={
          <Sidebar.Header collapsedLogo={<LogoWithoutText className="size-6" />}>
            <Sidebar.Brand logo={<LogoWithoutText className="size-6" />} title="Mastra Studio" />
            <Sidebar.SearchTrigger aria-label="Search and navigate" disabled />
            <Sidebar.Trigger />
          </Sidebar.Header>
        }
        nav={mainNav.map((section, index) => (
          <Sidebar.NavSection key={section.key} aria-label={section.title}>
            {index > 0 && <Sidebar.NavHeader>{section.title}</Sidebar.NavHeader>}
            <Sidebar.NavSkeleton
              label={LABEL}
              rows={section.items.filter(item => !item.hidden && !item.foldable).length + (index === 0 ? 1 : 0)}
            />
          </Sidebar.NavSection>
        ))}
        footer={<Sidebar.NavSkeleton label={LABEL} rows={3} />}
      >
        {/* Every page opens with this bar; holding it keeps the page from dropping in under it. */}
        <Header className="min-h-header-default shrink-0" />
      </AppShellSkeleton>
    </div>
  );
}
