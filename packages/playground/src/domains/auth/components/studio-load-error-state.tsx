import { LoadErrorState } from '@mastra/playground-ui/components/LoadErrorState';
import type { LoadErrorStateProps } from '@mastra/playground-ui/components/LoadErrorState';
import { StudioSessionExpired } from './studio-session-expired';

export type StudioLoadErrorStateProps = Omit<LoadErrorStateProps, 'sessionExpired'>;

/** A Studio page or tab whose data failed to load, with Studio's log in on an expired session. */
export function StudioLoadErrorState(props: StudioLoadErrorStateProps) {
  return <LoadErrorState {...props} sessionExpired={<StudioSessionExpired variant={props.variant ?? 'fill'} />} />;
}
