import type { ReactNode } from 'react';
import { EmptyState } from '@/ds/components/EmptyState';
import { LoadErrorState } from '@/ds/components/LoadErrorState';
import type { LoadErrorStateProps } from '@/ds/components/LoadErrorState';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';

export type ObservabilityCapabilityGateProps = {
  /** The store declares the capability the page needs. */
  enabled: boolean;
  /** The page's screen-reader heading while its body is not shown (the body brings its own). */
  heading: string;
  /** Shown when the store does not support the capability. */
  title: ReactNode;
  description: ReactNode;
  children: ReactNode;
};

/**
 * Renders its children when the store declares the capability they need, and says so when it does not.
 * The host renders `ObservabilityCapabilityGateSkeleton` while it loads the capabilities.
 */
export function ObservabilityCapabilityGate({
  enabled,
  heading,
  title,
  description,
  children,
}: ObservabilityCapabilityGateProps) {
  if (enabled) return children;

  return (
    <>
      <h1 className="sr-only">{heading}</h1>
      <EmptyState variant="fill" titleSlot={title} descriptionSlot={description} />
    </>
  );
}

export type ObservabilityCapabilityGateSkeletonProps = Pick<ObservabilityCapabilityGateProps, 'heading'>;

/** The page while the host loads the store's capabilities. */
export function ObservabilityCapabilityGateSkeleton({ heading }: ObservabilityCapabilityGateSkeletonProps) {
  return (
    <>
      <h1 className="sr-only">{heading}</h1>
      <div className="flex h-full items-center justify-center gap-2">
        <Spinner aria-label="Loading storage capabilities" />
        <Txt as="span" variant="caption" tone="muted">
          Loading storage capabilities
        </Txt>
      </div>
    </>
  );
}

export type ObservabilityCapabilityGateErrorProps = Pick<ObservabilityCapabilityGateProps, 'heading'> &
  Pick<LoadErrorStateProps, 'error' | 'onRetry' | 'retrying' | 'sessionExpired'>;

/**
 * The page when the host could not load the store's capabilities. A failed request says nothing about
 * what the store supports, so this says why it failed instead of the gate's "not supported" state.
 */
export function ObservabilityCapabilityGateError({ heading, ...props }: ObservabilityCapabilityGateErrorProps) {
  return (
    <>
      <h1 className="sr-only">{heading}</h1>
      <LoadErrorState title="Could not load storage capabilities" art="traces" {...props} />
    </>
  );
}
