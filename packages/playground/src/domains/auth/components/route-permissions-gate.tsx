import { BrandLoader } from '@mastra/playground-ui/components/BrandLoader';
import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { IconArrowRotateCounterClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateCounterClockwise';
import { is401UnauthorizedError, is403ForbiddenError } from '@mastra/playground-ui/utils/errors';
import { usePermissionPatterns } from '@mastra/react/hooks/auth';
import { ALL_SIDEBAR_PERMISSIONS } from '../route-permissions';
import { StudioLoadErrorState } from './studio-load-error-state';
import { MASTRA_STUDIO_CONFIG_LOCAL_STORAGE_KEY } from '@/domains/configuration/context/studio-config-context';

/**
 * Async replacement for the old static `P()` validator.
 *
 * On `main`, every route-permission literal was validated at module-eval time
 * against `PERMISSION_PATTERNS` imported synchronously from
 * `@mastra/core/auth/ee` — invalid literals threw immediately. We no longer
 * import the server-only EE code into the browser, so the authoritative pattern
 * vocabulary is fetched from `GET /auth/permission-patterns` instead.
 *
 * This gate is the single place that bridges that gap:
 * - while the patterns load, it renders a spinner (no children, no gating
 *   decisions made against an empty pattern set);
 * - once loaded, it validates every route-permission literal and throws on an
 *   invalid one (same fail-fast semantics as the old `P()`), surfacing via the
 *   app error boundary;
 * - otherwise it renders its children.
 *
 * Mounted once near the top of the app (see App.tsx), so every downstream
 * consumer (`RoutePermissionGuard`, `StudioIndexRedirect`, the sidebar) can
 * assume patterns are loaded and valid and only wait on the user's own
 * permissions.
 *
 * When RBAC is disabled, `usePermissionPatterns` resolves immediately with an
 * empty set and no request — route gating is a no-op, so the gate renders
 * children without validating.
 */

export interface RoutePermissionsGateProps {
  children: React.ReactNode;
  baseUrl: string;
}

export function RoutePermissionsGate({ children, baseUrl }: RoutePermissionsGateProps) {
  const { patterns, isLoading, error } = usePermissionPatterns();

  if (isLoading) {
    return <BrandLoader fill="screen" />;
  }

  if (is401UnauthorizedError(error) || is403ForbiddenError(error)) {
    return (
      <div className="h-screen w-full">
        <StudioLoadErrorState title="Failed to load studio" error={error} resource="Studio" />
      </div>
    );
  }

  if (error) {
    return <GateInvalidBaseUrl baseUrl={baseUrl} />;
  }

  // Only validate when RBAC is actually in effect (non-empty pattern set).
  // RBAC-off resolves with an empty set and gating is a no-op.
  if (patterns.size > 0) {
    for (const literal of ALL_SIDEBAR_PERMISSIONS) {
      if (!patterns.has(literal)) {
        throw new Error(
          `Invalid permission pattern: "${literal}". It is not in the server's ` +
            `PERMISSION_PATTERNS — check for a typo in route-permissions.ts.`,
        );
      }
    }
  }

  return <>{children}</>;
}

const GateInvalidBaseUrl = ({ baseUrl }: { baseUrl: string }) => {
  const handleReset = () => {
    localStorage.removeItem(MASTRA_STUDIO_CONFIG_LOCAL_STORAGE_KEY);
    window.location.reload();
  };

  return (
    <div className="h-screen w-full">
      <EmptyState
        variant="fill"
        layout="split"
        tone="error"
        iconSlot={<EmptyStateArt name="disconnected" />}
        titleSlot="Failed to load studio"
        descriptionSlot={`Studio could not reach the Mastra server at ${baseUrl}. Check that the instance URL and API prefix in Settings are correct, and that the server is running.`}
        actionSlot={
          <Button icon={<IconArrowRotateCounterClockwise />} onClick={handleReset}>
            Reset Studio configuration
          </Button>
        }
      />
    </div>
  );
};
