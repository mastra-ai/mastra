import type { ReactNode } from 'react';
import { ActivityDetail, ActivityItem } from '../activity';
import type { ActivityItemProps } from '../activity';

export interface SignalLineProps extends Omit<ActivityItemProps, 'prominent' | 'badges'> {
  /** Pills after the name, for what needs a color to stand out, such as a notification's priority. */
  badges?: ReactNode;
  /** Short facts read in plain text beside the name, such as a signal's mode (`snapshot`) or a notification's status. */
  notes?: readonly string[];
}

/**
 * The line for what reaches the agent besides the person's messages: signals, pinned Knowledge, notifications and
 * skills. It reads at answer size, like the lines that lead a run. Each caller brings its own icon, detail and body.
 */
export function SignalLine({ badges, notes = [], ...props }: SignalLineProps) {
  const extras =
    badges || notes.length > 0 ? (
      <>
        {badges}
        {notes.map(note => (
          <ActivityDetail key={note} className="shrink-0 basis-auto">
            {note}
          </ActivityDetail>
        ))}
      </>
    ) : undefined;

  return <ActivityItem {...props} prominent badges={extras} />;
}
