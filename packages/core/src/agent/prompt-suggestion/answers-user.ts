import type { RequestContext } from '../../request-context';
import type { MastraDBMessage } from '../message-list';
import { isUserAuthoredMessage } from '../signals';

/**
 * Whether a run answers a message its user can follow up on in a chat composer, the only place a
 * suggestion shows. A run woken by a notification or a reminder has nobody waiting for the reply,
 * and a channel such as Slack has no composer to offer it in. `input` holds the messages that
 * started the run; it is empty when the run carries on an earlier one, resumed or after a background task.
 */
export function runAnswersUser(input: MastraDBMessage[], requestContext: RequestContext): boolean {
  if (requestContext.get('channel')) return false;
  return input.length === 0 || input.some(isUserAuthoredMessage);
}
