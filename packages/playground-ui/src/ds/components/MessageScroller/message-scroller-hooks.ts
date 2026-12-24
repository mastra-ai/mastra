import * as React from 'react';

import { MessageScrollerActionsContext, MessageScrollerVisibilityContext } from './message-scroller-context';

const subscribeNowhere = () => () => {};
const noVisibility = () => undefined;

export const useOptionalMessageScroller = () => {
  const context = React.useContext(MessageScrollerActionsContext);
  return React.useMemo(() => {
    if (!context) return undefined;
    return {
      scrollToEnd: context.scrollToEnd,
      scrollToMessage: context.scrollToMessage,
      scrollToStart: context.scrollToStart,
      stopFollowing: context.stopFollowing,
    };
  }, [context]);
};

export const useOptionalMessageScrollerVisibility = () => {
  const store = React.useContext(MessageScrollerVisibilityContext);
  const getSnapshot = store?.getSnapshot ?? noVisibility;
  return React.useSyncExternalStore(store?.subscribe ?? subscribeNowhere, getSnapshot, getSnapshot);
};
