import { useState } from 'react';
import type { AgentSchedule } from './agent-schedule-format';
import { SCHEDULE_PRESETS, formatRunTime, nextCronRuns, scheduleFacts } from './agent-schedule-format';
import { ScheduleStatusText } from './schedule-status-badge';
import { Button } from '@/ds/components/Button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { Field, FieldDescription, FieldLabel } from '@/ds/components/Field';
import { TextFieldBlock } from '@/ds/components/FormFieldBlocks';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Skeleton } from '@/ds/components/Skeleton';
import { Textarea } from '@/ds/components/Textarea';
import { Txt } from '@/ds/components/Txt';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconPause } from '@/ds/icons/central/IconPause';
import { IconPlay } from '@/ds/icons/central/IconPlay';
import { toast } from '@/lib/toast';

const ONCE = 'once';
const CUSTOM = 'custom';
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** What the form asks the host to create; the host adds the agent and anything it owns, such as who runs it. */
export interface NewAgentSchedule {
  prompt: string;
  name?: string;
  /** A repeating schedule. */
  cron?: string;
  timezone?: string;
  /** When a repeating schedule stops, epoch ms. */
  endAt?: number;
  /** A one-off, epoch ms. */
  runAt?: number;
}

export interface AgentScheduleFormProps {
  onCreate: (schedule: NewAgentSchedule) => Promise<unknown>;
  onDone: () => void;
  /** Shown under the prompt: what each run does, e.g. that it starts a new conversation. */
  promptHint?: string;
  /** Shown under a custom cron, e.g. the host's minimum gap between runs. */
  cronHint?: string;
  /** Default and most days a repeating schedule keeps running. */
  days?: { default: number; max: number };
}

/** Creates a schedule: once, on a preset, or on a custom cron, with a preview of its next runs. */
export function AgentScheduleForm({
  onCreate,
  onDone,
  promptHint,
  cronHint = 'Five fields: minute hour day month weekday.',
  days: dayLimits = { default: 30, max: 90 },
}: AgentScheduleFormProps) {
  const [openedAt] = useState(() => Date.now());
  const [preset, setPreset] = useState<string>(SCHEDULE_PRESETS[1].cron);
  const [custom, setCustom] = useState('');
  const [inHours, setInHours] = useState('2');
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [days, setDays] = useState(String(dayLimits.default));
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [saving, setSaving] = useState(false);

  const once = preset === ONCE;
  const cron = preset === CUSTOM ? custom.trim() : once ? '' : preset;
  const runAt = openedAt + Number(inHours) * HOUR_MS;
  const endAt = openedAt + Number(days) * DAY_MS;
  const preview = once
    ? Number(inHours) > 0
      ? [new Date(runAt)]
      : []
    : cron
      ? nextCronRuns(cron, timezone || undefined, 3, new Date(openedAt), endAt)
      : [];

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await onCreate({
        prompt: prompt.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(once ? { runAt } : { cron, endAt, ...(timezone ? { timezone } : {}) }),
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Couldn’t schedule. Try again.');
      return;
    } finally {
      setSaving(false);
    }
    toast.success('Scheduled');
    onDone();
  };

  return (
    <form noValidate className="flex min-h-0 flex-col" onSubmit={submit}>
      <DialogBody>
        <TextFieldBlock
          name="name"
          label="Name"
          placeholder="Threat sweep"
          value={name}
          onChange={event => setName(event.target.value)}
        />
        <Field>
          <FieldLabel>Runs</FieldLabel>
          <Select value={preset} onValueChange={setPreset}>
            <SelectTrigger aria-label="Runs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ONCE}>Once</SelectItem>
              {SCHEDULE_PRESETS.map(option => (
                <SelectItem key={option.cron} value={option.cron}>
                  {option.label}
                </SelectItem>
              ))}
              <SelectItem value={CUSTOM}>Custom cron</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        {once ? (
          <TextFieldBlock
            name="inHours"
            label="In how many hours"
            type="number"
            value={inHours}
            onChange={event => setInHours(event.target.value)}
          />
        ) : (
          <>
            {preset === CUSTOM ? (
              <TextFieldBlock
                name="cron"
                label="Cron"
                placeholder="0 */4 * * *"
                value={custom}
                onChange={event => setCustom(event.target.value)}
                helpText={cronHint}
              />
            ) : null}
            <TextFieldBlock
              name="timezone"
              label="Timezone"
              value={timezone}
              onChange={event => setTimezone(event.target.value)}
            />
            <TextFieldBlock
              name="days"
              label="Days to keep running"
              type="number"
              value={days}
              onChange={event => setDays(event.target.value)}
              helpText={`Between 1 and ${dayLimits.max}.`}
            />
          </>
        )}
        <Field>
          <FieldLabel htmlFor="schedule-prompt">Prompt</FieldLabel>
          <Textarea
            id="schedule-prompt"
            value={prompt}
            onChange={event => setPrompt(event.target.value)}
            placeholder="Run the threat sweep and report anything new."
          />
          {promptHint ? <FieldDescription>{promptHint}</FieldDescription> : null}
        </Field>
        <div className="flex flex-col gap-1">
          <Txt variant="label">{once ? 'Runs' : 'Next runs'}</Txt>
          {preview.length ? (
            preview.map(run => (
              <Txt key={run.getTime()} variant="body-sm" tone="muted">
                {formatRunTime(run, once ? undefined : timezone || undefined)}
              </Txt>
            ))
          ) : (
            <Txt variant="body-sm" tone="muted">
              {once || cron ? 'This doesn’t run before it ends.' : 'Enter a cron.'}
            </Txt>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button
          type="submit"
          variant="primary"
          className="ml-auto"
          loading={saving}
          disabled={!prompt.trim() || !preview.length}
        >
          Schedule
        </Button>
      </DialogFooter>
    </form>
  );
}

interface RowActions {
  onToggle: (scheduleId: string, action: 'pause' | 'resume') => Promise<unknown>;
  onRemove: (scheduleId: string) => Promise<unknown>;
}

function AgentScheduleRow({
  schedule,
  canEdit,
  onToggle,
  onRemove,
}: RowActions & { schedule: AgentSchedule; canEdit: boolean }) {
  const [busy, setBusy] = useState<'toggle' | 'remove'>();
  const active = schedule.status === 'active';

  const run = async (kind: 'toggle' | 'remove', action: () => Promise<unknown>, failure: string) => {
    setBusy(kind);
    try {
      await action();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : failure);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <li className="flex min-w-0 items-start gap-2 py-1">
      <span className="flex min-w-0 flex-1 flex-col">
        <Txt as="span" variant="body-sm" truncate title={schedule.prompt}>
          {schedule.name ?? schedule.prompt}
        </Txt>
        <span className="flex min-w-0 flex-wrap gap-x-2">
          {scheduleFacts(schedule).map(fact => (
            <Txt key={fact} as="span" variant="body-sm" tone="muted">
              {fact}
            </Txt>
          ))}
        </span>
      </span>
      {active ? null : <ScheduleStatusText status={schedule.status} />}
      {canEdit && schedule.status !== 'completed' ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={active ? 'Pause schedule' : 'Resume schedule'}
          loading={busy === 'toggle'}
          onClick={() =>
            void run('toggle', () => onToggle(schedule.id, active ? 'pause' : 'resume'), 'Couldn’t change it.')
          }
        >
          {active ? <IconPause /> : <IconPlay />}
        </Button>
      ) : null}
      {canEdit ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="Remove schedule"
          loading={busy === 'remove'}
          onClick={() => void run('remove', () => onRemove(schedule.id), 'Couldn’t remove the schedule.')}
        >
          <IconCrossMedium />
        </Button>
      ) : null}
    </li>
  );
}

export interface AgentSchedulesProps extends RowActions, Omit<AgentScheduleFormProps, 'onDone'> {
  schedules: AgentSchedule[];
  /** Whether the viewer may add, pause and remove schedules. */
  canEdit: boolean;
  /** Shown when there are none. */
  emptyMessage?: string;
}

/** An agent's schedules, with what each asks and when it runs next, and a dialog to add one. */
export function AgentSchedules({
  schedules,
  canEdit,
  emptyMessage = 'Nothing scheduled.',
  onToggle,
  onRemove,
  ...formProps
}: AgentSchedulesProps) {
  const [opening, setOpening] = useState(0);
  const [open, setOpen] = useState(false);

  return (
    <div className="flex flex-col gap-2">
      {schedules.length ? (
        <ul className="flex flex-col gap-1">
          {schedules.map(schedule => (
            <AgentScheduleRow
              key={schedule.id}
              schedule={schedule}
              canEdit={canEdit}
              onToggle={onToggle}
              onRemove={onRemove}
            />
          ))}
        </ul>
      ) : (
        <Txt variant="body-sm" tone="muted">
          {emptyMessage}
        </Txt>
      )}
      {canEdit ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="self-start"
          onClick={() => {
            setOpening(n => n + 1);
            setOpen(true);
          }}
        >
          Schedule
        </Button>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle>Schedule this agent</DialogTitle>
            <DialogDescription>The agent runs the prompt on its own, on the schedule you pick.</DialogDescription>
          </DialogHeader>
          {opening > 0 ? <AgentScheduleForm key={opening} {...formProps} onDone={() => setOpen(false)} /> : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The list's place while the host loads it. */
export function AgentSchedulesSkeleton() {
  return (
    <div role="status" aria-label="Loading schedules" className="flex flex-col gap-2">
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  );
}
