import type { ComponentProps, ComponentPropsWithoutRef } from 'react';
import { useState } from 'react';

import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '../MessageScroller';
import type {
  MessageScrollerButtonProps,
  MessageScrollerContentProps,
  MessageScrollerProviderProps,
  MessageScrollerViewportProps,
} from '../MessageScroller';

import {
  ChatShellComposerInputContext,
  ChatShellRegionsContext,
  createChatShellRegions,
  useChatShellRegions,
} from './chat-shell-context';
import { mergeRefs } from '@/lib/merge-refs';
import { cn } from '@/lib/utils';

export type ChatShellProps = ComponentPropsWithoutRef<'div'> & {
  scroller?: Omit<MessageScrollerProviderProps, 'children'>;
  /** Fades the whole shell in over 300ms when it mounts, for a page that swaps it in after a load. By default it
   * shows at once. */
  appear?: boolean;
};

/**
 * A chat page frame with exactly one scroll container. Bars sit above it, the
 * composer docks inside it, every region shares one column.
 *
 * Tuned through custom properties, all defaulted here: `--chat-column` (column
 * width), `--chat-surface` (the colour the composer veil ramps to — the shell
 * paints no fill of its own and inherits whatever surface hosts it, so this has
 * to name that same surface), `--chat-fade` (the band the veil ramps in
 * across, above the composer), `--chat-veil` (strongest it gets, opaque by
 * default so nothing reads under the composer), `--chat-gutter` (room below the
 * composer), `--chat-edge` (room on both sides, so the scrollbar never overlaps
 * the composer), `--chat-inset-end` (room an overlay panel claims on the end edge).
 * Left unset: `--chat-header-room` (height of a header the host floats over the
 * top of the shell, cleared by `ChatShell.Content`'s `headroom`).
 */
export function ChatShellRoot({ className, scroller, appear = false, ...props }: ChatShellProps) {
  const [regions] = useState(createChatShellRegions);

  return (
    <MessageScrollerProvider {...scroller}>
      <ChatShellRegionsContext.Provider value={regions}>
        <div
          data-slot="chat-shell"
          className={cn(
            '@container relative isolate flex min-h-0 min-w-0 flex-col',
            '[--chat-column:48rem] [--chat-edge:0.5rem] [--chat-fade:2rem] [--chat-gutter:0.75rem] [--chat-inset-end:0px]',
            '[--chat-surface:var(--color-background)] [--chat-veil:100%]',
            appear &&
              'duration-300 ease-[cubic-bezier(0.2,0,0,1)] fill-mode-backwards motion-safe:animate-in motion-safe:fade-in-0',
            className,
          )}
          {...props}
        />
      </ChatShellRegionsContext.Provider>
    </MessageScrollerProvider>
  );
}

/**
 * Full-width row above the scroller (session header, goal bar). No end inset: the
 * overlay panel it would dodge floats inside the stage, below the bars.
 */
export function ChatShellBar({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div data-slot="chat-shell-bar" className={cn('min-w-0 shrink-0', className)} {...props} />;
}

/** Positioned region holding the scroller plus anything overlaying it. */
export function ChatShellStage({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <MessageScroller className={cn('h-auto min-h-0 flex-1', className)} {...props} />;
}

/**
 * The one scroll container. It takes the end inset itself — on an ancestor the
 * same room would drag the scrollbar inward, off the true edge. No overscroll
 * bounce vertically: the dock is sticky inside this box, so the rubber band
 * would carry the composer off its edge along with the transcript. Horizontal
 * overscroll stays native so trackpad swipes can navigate browser history.
 *
 * The same edge room on both sides keeps the scrollbar clear of the composer and
 * the column centred, with a matching gutter for classic scrollbars.
 */
export function ChatShellViewport({ className, children, ...props }: MessageScrollerViewportProps) {
  return (
    <MessageScrollerViewport
      className={cn(
        'h-auto min-h-0 flex-1 overscroll-y-none ps-(--chat-edge) pe-[calc(var(--chat-edge)+var(--chat-inset-end))]',
        '[scrollbar-gutter:stable_both-edges]',
        'transition-[padding] duration-360 ease-out-custom motion-reduce:transition-none',
        className,
      )}
      {...props}
    >
      {/* Sticky against the scroller itself is clamped to its box, not the
          scrolled height, and strands the dock mid-transcript. */}
      <div data-slot="chat-shell-track" className="relative flex min-h-full min-w-0 flex-col">
        {children}
      </div>
    </MessageScrollerViewport>
  );
}

export type ChatShellContentProps = MessageScrollerContentProps & {
  /** Leaves 24px above the first message, plus `--chat-header-room` when the host floats a header over the top of
   * the shell. Under a non-empty `ChatShell.Bar`, which already sits below that header, only the 24px stays. By
   * default the content starts at the top edge. */
  headroom?: boolean;
};

/** Scrolling content. The air above the composer belongs to the dock's fade band. */
export function ChatShellContent({ className, headroom = false, ...props }: ChatShellContentProps) {
  return (
    <MessageScrollerContent
      className={cn(
        'flex-1',
        // A sibling selector, not `:has()`: under `:has()` every new message would restyle the whole transcript.
        headroom &&
          'pt-[calc(var(--chat-header-room,0px)+1.5rem)] [[data-slot=chat-shell-bar]:not(:empty)~[data-slot=message-scroller]_&]:pt-6',
        className,
      )}
      {...props}
    />
  );
}

export type ChatShellColumnProps = ComponentProps<'div'> & {
  /** The composer's column: 4px of side room instead of 12px (16px from `md`). It keeps the reading width but gives
   * back most of the gutter, so the composer reads as the page's input rather than another message. */
  composer?: boolean;
};

/** The shared reading column. Every chat region must go through it. */
export function ChatShellColumn({ className, composer = false, ...props }: ChatShellColumnProps) {
  return (
    <div
      data-slot="chat-shell-column"
      className={cn(
        'mx-auto flex w-full max-w-(--chat-column) min-w-0 flex-col',
        composer ? 'px-1' : 'px-3 md:px-4',
        className,
      )}
      {...props}
    />
  );
}

/** The conversation's reading column. Positioned, so overlays such as `TranscriptAnnotations` travel with the text. */
export function ChatShellTranscript({ className, ref, ...props }: ComponentProps<'div'>) {
  const { transcriptRef } = useChatShellRegions();
  return <ChatShellColumn ref={mergeRefs(transcriptRef, ref)} className={cn('relative', className)} {...props} />;
}

export interface ChatShellTurnProps extends ComponentPropsWithoutRef<'div'> {
  /** Opened by a user message: the turn reserves room and releases it through a slow drift. */
  opensTurn?: boolean;
  /** Holds the reply's share of the screen open under the live turn while the run answers. */
  holdsRoom?: boolean;
  /** Restored mid-run: the room is already due, so it opens with no transition. */
  restored?: boolean;
}

/**
 * One user turn and the reply under it. The room is the answer's share of the
 * screen: the scroller parks the sent message exactly one room above the end of
 * the box, so wherever the composer ends the message rests with this much space
 * under it, and the scroller has nothing to follow until the answer outgrows it.
 * A full screen parked the message against the very top; 70 leaves it breathing.
 * Opening must outrun the scroller's trip; closing is the conversation settling.
 */
export function ChatShellTurn({ opensTurn, holdsRoom, restored, className, ...props }: ChatShellTurnProps) {
  return (
    <div
      data-slot="chat-shell-turn"
      data-opens-turn={opensTurn ? 'true' : undefined}
      data-holds-room={holdsRoom ? 'true' : undefined}
      className={cn(
        'flex flex-col',
        opensTurn &&
          'min-h-0 transition-[min-height] duration-[1500ms] ease-[cubic-bezier(0.3,0,0.2,1)] motion-reduce:transition-none',
        holdsRoom && 'min-h-[70cqh] duration-[440ms] ease-[cubic-bezier(0.2,0,0.2,1)] starting:min-h-0',
        holdsRoom && restored && 'transition-none',
        className,
      )}
      {...props}
    />
  );
}

/**
 * Composer region, sticky but left in flow: its own height reserves the room the
 * transcript scrolls behind, so nothing measures it and a composer growing under
 * the cursor resizes no box the scroller watches.
 *
 * Behind it, one sheet of the page masked in from the dock's top edge, reaching
 * `--chat-veil` `--chat-fade` down. The transcript stays fully legible until it
 * meets the composer, then nothing shows through around its corners or under it.
 * `--chat-fade` is also the air between a resting transcript and the composer.
 * Its `--chat-gutter` of bottom room grows by the device's safe-area inset, so a
 * home indicator never covers the composer.
 *
 * Its `ComposerInput` is the conversation's composer, the one
 * `TranscriptAnnotations` focuses.
 */
export function ChatShellDock({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  const { composerInputRef } = useChatShellRegions();

  return (
    <ChatShellComposerInputContext.Provider value={composerInputRef}>
      <div
        data-slot="chat-shell-dock"
        className={cn(
          'sticky bottom-0 z-10 mt-(--chat-fade) shrink-0 pb-[calc(var(--chat-gutter)+env(safe-area-inset-bottom,0px))]',
          'before:pointer-events-none before:absolute before:inset-0 before:-z-10',
          'before:bg-(--chat-surface) before:[mask-image:linear-gradient(to_bottom,transparent,rgb(0_0_0/var(--chat-veil))_var(--chat-fade))]',
          className,
        )}
        {...props}
      />
    </ChatShellComposerInputContext.Provider>
  );
}

/**
 * Jump-to-latest, floating just above the dock. It belongs inside the dock:
 * anywhere else it centres on a box the scrollbar has not narrowed, landing off
 * the composer's axis.
 */
export function ChatShellScrollButton({ className, ...props }: MessageScrollerButtonProps) {
  return (
    <div
      data-slot="chat-shell-scroll-button"
      className="pointer-events-none absolute inset-x-0 bottom-[calc(100%+0.5rem)] flex"
    >
      <ChatShellColumn className="flex-row justify-center">
        <MessageScrollerButton
          className={cn('pointer-events-auto static translate-x-0 rtl:translate-x-0', className)}
          {...props}
        />
      </ChatShellColumn>
    </div>
  );
}
