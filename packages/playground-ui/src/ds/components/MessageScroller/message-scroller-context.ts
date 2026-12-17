import * as React from 'react';

import type { MessageScrollerVisibilityStore } from './message-scroller-visibility-store';

export type MessageScrollerDefaultScrollPosition = 'start' | 'end' | 'last-anchor';
export type MessageScrollerButtonDirection = 'start' | 'end';
export type MessageScrollerScrollAlign = 'start' | 'center' | 'end' | 'nearest';

export type MessageScrollerScrollOptions = {
  align?: MessageScrollerScrollAlign;
  behavior?: ScrollBehavior;
  scrollMargin?: number;
};

export type MessageScrollerScrollable = {
  start: boolean;
  end: boolean;
};

export type MessageScrollerVisibility = {
  currentAnchorId: string | undefined;
  visibleMessageIds: string[];
};

export type MessageScrollerActionsContextValue = {
  notifyContentResize: () => void;
  notifyScroll: () => void;
  registerItem: (messageId: string, element: HTMLElement, scrollAnchor: boolean) => () => void;
  scrollToEnd: (options?: MessageScrollerScrollOptions) => boolean;
  scrollToMessage: (messageId: string, options?: MessageScrollerScrollOptions) => boolean;
  scrollToStart: (options?: MessageScrollerScrollOptions) => boolean;
  setContentElement: (element: HTMLDivElement | null) => void;
  setRootElement: (element: HTMLDivElement | null) => void;
  setViewportElement: (element: HTMLDivElement | null) => void;
  stopFollowing: () => void;
  syncAfterScroll: () => void;
};

export const DEFAULT_SCROLLABLE: MessageScrollerScrollable = { start: false, end: false };
export const DEFAULT_VISIBILITY: MessageScrollerVisibility = { currentAnchorId: undefined, visibleMessageIds: [] };
export const DEFAULT_SCROLL_EDGE_THRESHOLD = 8;
export const DEFAULT_SCROLL_MARGIN = 0;
export const DEFAULT_SCROLL_PREVIOUS_ITEM_PEEK = 64;
export const DEFAULT_REACH_START_THRESHOLD = 160;

// Looser than the edge threshold, which only decides whether the scroll buttons
// are active: how far from the end a reader may sit and still be carried along
// by growing content.
export const AUTO_SCROLL_ATTACH_THRESHOLD = 160;

export const MessageScrollerActionsContext = React.createContext<MessageScrollerActionsContextValue | null>(null);
export const MessageScrollerScrollableContext = React.createContext<MessageScrollerScrollable | null>(null);
export const MessageScrollerVisibilityContext = React.createContext<MessageScrollerVisibilityStore | null>(null);

const useRequiredContext = <TValue>(context: React.Context<TValue | null>, hookName: string) => {
  const value = React.useContext(context);
  if (!value) throw new Error(`${hookName} must be used within MessageScrollerProvider.`);
  return value;
};

export const useRequiredMessageScrollerActionsContext = (hookName: string) =>
  useRequiredContext(MessageScrollerActionsContext, hookName);

export const useRequiredMessageScrollerScrollableContext = (hookName: string) =>
  useRequiredContext(MessageScrollerScrollableContext, hookName);

export const useRequiredMessageScrollerVisibilityContext = (hookName: string) =>
  useRequiredContext(MessageScrollerVisibilityContext, hookName);
