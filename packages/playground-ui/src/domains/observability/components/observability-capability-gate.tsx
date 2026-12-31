import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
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

export type ObservabilityCapabilityGateErrorProps = Pick<ObservabilityCapabilityGateProps, 'heading'> & {
  /** Asks for the capabilities again. */
  onRetry: () => void;
};

/**
 * The page when the host could not load the store's capabilities. A failed request says nothing about
 * what the store supports, so this offers a retry instead of the gate's "not supported" state.
 */
export function ObservabilityCapabilityGateError({ heading, onRetry }: ObservabilityCapabilityGateErrorProps) {
  return (
    <>
      <h1 className="sr-only">{heading}</h1>
      <EmptyState
        variant="fill"
        tone="error"
        titleSlot="Could not load storage capabilities"
        descriptionSlot="The server didn't say which features its observability storage supports."
        actionSlot={
          <Button type="button" variant="default" onClick={onRetry}>
            Try again
          </Button>
        }
      />
    </>
  );
}
