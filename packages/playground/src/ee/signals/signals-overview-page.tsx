import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { TraceIntelligenceEntityIndex, TraceIntelligenceProvider } from '@mastra/playground-ui/ee/signals';
import { Navigate, useSearchParams } from 'react-router';
import { Link } from '../../lib/link';
import { useEntityIndexUrlState } from './use-entity-index-url-state';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';
import { navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/intelligence')];

export function SignalsOverviewPage() {
  return (
    <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
      <h1 className="sr-only">Intelligence</h1>
      <TraceIntelligenceProvider cacheScope="oss-studio" LinkComponent={Link}>
        <SignalsOverviewContent />
      </TraceIntelligenceProvider>
    </PageLayout>
  );
}

function SignalsOverviewContent() {
  const urlState = useEntityIndexUrlState();
  const [searchParams] = useSearchParams();
  const legacyEntityId = searchParams.get('agent');

  if (legacyEntityId) {
    const detailSearch = new URLSearchParams(searchParams);
    detailSearch.delete('agent');
    const query = detailSearch.toString();
    return (
      <Navigate
        replace
        to={`/intelligence/entities/agent/${encodeURIComponent(legacyEntityId)}${query ? `?${query}` : ''}`}
      />
    );
  }

  return (
    <TraceIntelligenceEntityIndex
      entityType="agent"
      {...urlState}
      sessionExpired={<StudioSessionExpired />}
      getEntityHref={entity => {
        const detailSearch = new URLSearchParams();
        for (const key of ['datePreset', 'dateFrom', 'dateTo']) {
          const value = searchParams.get(key);
          if (value) detailSearch.set(key, value);
        }
        const query = detailSearch.toString();
        return `/intelligence/entities/${encodeURIComponent(entity.entityType)}/${encodeURIComponent(entity.entityId)}${query ? `?${query}` : ''}`;
      }}
    />
  );
}
