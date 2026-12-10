import { BrandLoader } from '@mastra/playground-ui/components/BrandLoader';
import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { IconArrowLeft } from '@mastra/playground-ui/icons/central/IconArrowLeft';
import { IconEyeOpen } from '@mastra/playground-ui/icons/central/IconEyeOpen';
import type { LinkComponentProviderProps } from '@mastra/playground-ui/lib/framework';
import { LinkComponentProvider } from '@mastra/playground-ui/lib/framework';
import { useAuthCapabilities, isAuthenticated } from '@mastra/react/hooks/auth';
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router';
import { useBuilderAgentAccess } from '../hooks/use-builder-agent-access';
import { useRoleImpersonation } from '@/domains/auth/hooks/use-role-impersonation';
import { ModelSetupGuide } from '@/domains/llm/components/model-setup-guide';
import { StudioGatewayCredits } from '@/domains/llm/components/studio-gateway-credits';
import { Link } from '@/lib/link';

export interface AgentBuilderRootLayoutProps {
  paths: LinkComponentProviderProps['paths'];
}

export const AgentBuilderRootLayout = ({ paths }: AgentBuilderRootLayoutProps) => {
  const location = useLocation();
  const { data: authCapabilities, isLoading } = useAuthCapabilities();

  if (isLoading) {
    return <BrandLoader fill="screen" />;
  }

  if (authCapabilities?.enabled && !isAuthenticated(authCapabilities)) {
    const redirectPath = `${location.pathname}${location.search}${location.hash}`;
    const url = `/login?redirect=${encodeURIComponent(redirectPath)}`;
    return <Navigate to={url} replace />;
  }

  return <AgentBuilderPermissionsGuard paths={paths} />;
};

const AgentBuilderPermissionsGuard = ({ paths }: AgentBuilderRootLayoutProps) => {
  const navigate = useNavigate();
  const { isLoading, denialReason, hasAgentFeature } = useBuilderAgentAccess();

  if (isLoading) {
    return <BrandLoader fill="screen" />;
  }

  if (denialReason === 'permission-denied') {
    return <AccessDeniedScreen />;
  }

  if (denialReason === 'error') {
    return (
      <div className="flex h-screen items-center justify-center">
        <EmptyState titleSlot="Error" descriptionSlot="Failed to load Agent Builder configuration." />
      </div>
    );
  }

  if (denialReason === 'not-configured') {
    return (
      <div className="flex h-screen items-center justify-center">
        <EmptyState
          titleSlot="Agent Builder Not Configured"
          descriptionSlot="Agent Builder is not enabled. Contact your administrator to enable this feature."
        />
      </div>
    );
  }

  // Redirect to first available feature
  if (!hasAgentFeature) {
    return (
      <div className="flex h-screen items-center justify-center">
        <EmptyState titleSlot="No Features Enabled" descriptionSlot="No Agent Builder features are configured." />
      </div>
    );
  }

  return (
    <TooltipProvider>
      <LinkComponentProvider Link={Link} navigate={navigate} paths={paths}>
        <StudioGatewayCredits>
          <Outlet />
        </StudioGatewayCredits>
        <Toaster position="bottom-right" />
        {/* Opened from any model picker's notice, so it outlives the picker. */}
        <ModelSetupGuide />
      </LinkComponentProvider>
    </TooltipProvider>
  );
};

function AccessDeniedScreen() {
  const { isImpersonating, impersonatedRole, stopImpersonation } = useRoleImpersonation();

  return (
    <div className="flex h-screen items-center justify-center">
      <div className="flex flex-col items-center gap-4">
        <EmptyState
          titleSlot="Access Denied"
          descriptionSlot="You don't have permission to access the Agent Builder."
        />
        <div className="flex items-center gap-2">
          <Button render={<Link href="/agents" />} size="sm" icon={<IconArrowLeft />}>
            Back to Studio
          </Button>
          {isImpersonating && (
            <Button variant="default" size="sm" onClick={stopImpersonation} icon={<IconEyeOpen />}>
              Exit {impersonatedRole?.name} preview
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
