import { statusDotClass } from '@mastra/playground-ui/components/StatusIndicators';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { BrowserFrameSkeleton } from '@mastra/playground-ui/domains/agents/components/agent-panel-skeletons';
import { cn } from '@mastra/playground-ui/utils/cn';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useBrowserFrame, useBrowserSession } from '../../context/browser-session-context';
import type { StreamStatus } from '../../hooks/use-browser-stream';
import { useClickRipple } from '../../hooks/use-click-ripple';
import { useInputCoordination } from '../../hooks/use-input-coordination';
import { useKeyboardInteraction } from '../../hooks/use-keyboard-interaction';
import { useMouseInteraction } from '../../hooks/use-mouse-interaction';
import { AgentBusyOverlay } from './agent-busy-overlay';
import { ClickRippleOverlay } from './click-ripple-overlay';

interface BrowserViewFrameProps {
  className?: string;
  onStatusChange?: (status: StreamStatus) => void;
  onUrlChange?: (url: string | null) => void;
  onFirstFrame?: () => void;
}

/**
 * Browser view frame component that displays screencast stream.
 *
 * Consumes the shared WebSocket connection from BrowserSessionContext.
 * Uses useRef pattern for img.src updates to bypass React virtual DOM.
 */
export function BrowserViewFrame({ className, onStatusChange, onUrlChange, onFirstFrame }: BrowserViewFrameProps) {
  const imgRef = useRef<HTMLImageElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hasFrameRef = useRef(false);
  const [hasFrame, setHasFrame] = useState(false);
  const [isInteractive, setIsInteractive] = useState(false);
  // Get shared state from context (WebSocket is managed by provider)
  const { status, currentUrl, viewport, sendMessage } = useBrowserSession();
  const { latestFrame } = useBrowserFrame();

  // Update img.src when new frame arrives
  useEffect(() => {
    if (latestFrame && imgRef.current) {
      imgRef.current.src = `data:image/jpeg;base64,${latestFrame}`;
      if (!hasFrameRef.current) {
        hasFrameRef.current = true;
        setHasFrame(true);
      }
    }
  }, [latestFrame]);

  const exitInteractive = useCallback(() => {
    setIsInteractive(false);
  }, []);

  const handleFrameClick = useCallback(() => {
    if (status === 'streaming') {
      setIsInteractive(true);
    }
  }, [status]);

  const { isAgentBusy, activeToolName } = useInputCoordination();

  useMouseInteraction({
    imgRef,
    viewport,
    sendMessage,
    enabled: status === 'streaming' && !isAgentBusy,
  });

  useKeyboardInteraction({
    sendMessage,
    enabled: isInteractive && status === 'streaming' && hasFrame && !isAgentBusy,
    onEscape: exitInteractive,
  });

  const { ripples, removeRipple } = useClickRipple({
    imgRef,
    viewport,
    enabled: status === 'streaming' && hasFrame && !isAgentBusy,
  });

  // Notify parent of status changes
  useEffect(() => {
    onStatusChange?.(status);
  }, [status, onStatusChange]);

  // Notify parent of URL changes
  useEffect(() => {
    onUrlChange?.(currentUrl);
  }, [currentUrl, onUrlChange]);

  // Notify parent when first frame arrives (reliable signal that browser is active)
  useEffect(() => {
    if (hasFrame) {
      onFirstFrame?.();
    }
  }, [hasFrame, onFirstFrame]);

  // Exit interactive mode on click-outside or window blur
  useEffect(() => {
    if (!isInteractive) return;

    function handleDocumentMouseDown(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsInteractive(false);
      }
    }

    function handleWindowBlur() {
      setIsInteractive(false);
    }

    document.addEventListener('mousedown', handleDocumentMouseDown);
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      document.removeEventListener('mousedown', handleDocumentMouseDown);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [isInteractive]);

  // Reset interactive mode when status changes away from streaming
  useEffect(() => {
    if (status !== 'streaming') {
      setIsInteractive(false);
    }
  }, [status]);

  const isLoading = (status === 'connecting' || status === 'browser_starting' || status === 'streaming') && !hasFrame;
  const isReconnecting = status === 'disconnected' && hasFrame;
  const hasError = status === 'error';

  return (
    <div
      ref={containerRef}
      className={cn(
        'relative aspect-video w-full overflow-hidden rounded-md bg-background',
        isInteractive && !isAgentBusy && 'ring-2 ring-success-indicator',
        isInteractive && isAgentBusy && 'ring-2 ring-warning-indicator',
        className,
      )}
    >
      {/* Image element - always rendered, hidden via opacity until first frame loads */}
      <img
        ref={imgRef}
        alt="Browser screencast"
        onClick={handleFrameClick}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleFrameClick();
          }
        }}
        tabIndex={status === 'streaming' ? 0 : -1}
        role="button"
        className={cn(
          'absolute inset-0 h-full w-full object-contain',
          hasFrame ? 'opacity-100' : 'opacity-0',
          status === 'streaming' && (isInteractive ? 'cursor-text' : 'cursor-pointer'),
        )}
      />

      {/* Click ripple feedback overlay */}
      <ClickRippleOverlay ripples={ripples} onAnimationEnd={removeRipple} />

      {/* Agent busy overlay - shown when agent is executing a browser tool */}
      {isAgentBusy && <AgentBusyOverlay toolName={activeToolName} />}

      {/* Loading skeleton - shown until first frame arrives */}
      {isLoading && <BrowserFrameSkeleton />}

      {/* Reconnecting overlay - shown over last frame */}
      {isReconnecting && (
        <div className="absolute inset-0 flex items-center justify-center bg-sidebar/80">
          <div role="status" className="flex items-center gap-2">
            <span aria-hidden className={statusDotClass({ tone: 'progress' })} />
            <Txt as="span" tone="muted">
              Reconnecting…
            </Txt>
          </div>
        </div>
      )}

      {/* Error overlay */}
      {hasError && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-3 px-4 py-4 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-destructive-subtle">
              <svg
                className="h-7 w-7 text-destructive-foreground"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.5}
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"
                />
              </svg>
            </div>
            <div className="flex flex-col gap-1">
              <Txt as="span" variant="heading" className="text-white">
                Connection Error
              </Txt>
              <Txt as="span" className="text-white/70">
                Failed to connect to browser
              </Txt>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
