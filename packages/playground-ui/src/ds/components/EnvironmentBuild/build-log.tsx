import { ArrowDown, ArrowUp, Check, EllipsisVertical, ListFilter, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod/v4';
import { pairRepoResults, parseBuildLogLine } from './build-log-line';
import type { BuildLogLine } from './build-log-line';
import { formatTimeAgo, formatUtcTime } from './environment-build';
import type { EnvironmentBuild } from './environment-build';
import { Badge } from '@/ds/components/Badge';
import type { BadgeVariant } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Notice } from '@/ds/components/Notice';
import { Skeleton } from '@/ds/components/Skeleton';
import { Spinner } from '@/ds/components/Spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip/tooltip';
import { Txt } from '@/ds/components/Txt';
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard';
import { useLocalStorageState } from '@/hooks/use-local-storage-state';
import { cn } from '@/lib/utils';

/** Within this many pixels of the bottom, new lines keep the log scrolled to the end. */
const STICK_TO_END_PX = 24;

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;
type Level = (typeof LEVELS)[number];
/** The reader's chosen minimum level, kept across builds and visits. */
const MIN_LEVEL_STORAGE_KEY = 'mastra:environment-build-log:min-level';
const LEVEL_TEXT: Record<Level, string> = {
  debug: 'text-muted-foreground',
  info: 'text-badge-blue-foreground',
  warn: 'text-warning-indicator',
  error: 'text-destructive-indicator',
};

const LEVEL_BADGE: Record<Level, BadgeVariant> = {
  debug: 'neutral',
  info: 'info',
  warn: 'warning',
  error: 'destructive',
};

function levelRank(level: string | undefined): number {
  return LEVELS.indexOf(level as Level);
}

/**
 * One build's failure reason and log. While the build runs, new lines append
 * and the log follows them unless the reader scrolled up. A finished build's
 * log loads a page at a time as the reader reaches its end.
 */
export function EnvironmentBuildLog({
  build,
  lines,
  live,
  caughtUp,
  error,
  onLoadMore,
}: {
  /** The latest read of the build, for its failure reason. */
  build: EnvironmentBuild | undefined;
  /** Log lines read so far; undefined until the first page arrives. */
  lines: string[] | undefined;
  /** The build is still running, so lines keep arriving. */
  live: boolean;
  /** The last read returned no new lines. */
  caughtUp: boolean;
  error: string | undefined;
  onLoadMore: () => void;
}) {
  const logRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLSpanElement>(null);
  const stickToEnd = useRef(true);
  const [atEnd, setAtEnd] = useState(true);
  const canLoadMore = !live && !caughtUp && lines !== undefined;
  const [minLevel, setMinLevel] = useLocalStorageState<Level>({
    initialKey: MIN_LEVEL_STORAGE_KEY,
    defaultValue: 'info',
    schema: z.enum(LEVELS),
  });
  const [newestFirst, setNewestFirst] = useState(false);
  const { handleCopy: copyLog } = useCopyToClipboard({
    text: lines?.join('\n') ?? '',
    copyMessage: 'Build log copied',
  });
  const parsed = useMemo(() => (lines ? pairRepoResults(lines.map(parseBuildLogLine)) : undefined), [lines]);
  const startedAt = parsed?.find(line => line.at !== undefined)?.at;
  const columns = {
    time: parsed?.some(line => line.at !== undefined) ?? false,
    level: parsed?.some(line => levelRank(line.level) >= 0) ?? false,
    label: parsed?.some(line => line.label !== undefined) ?? false,
  };
  // The helper step still waiting on its result, while the build runs.
  const running = live ? parsed?.findLast(line => line.kind === 'step') : undefined;
  // Lines without a level are always shown. A result line shows on its step instead, unless it carries an error.
  const shown = parsed
    ?.map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => !line.paired || (line.result?.status === 'failed' && line.result.error))
    .filter(({ line }) => levelRank(line.level) < 0 || levelRank(line.level) >= levelRank(minLevel));
  if (newestFirst) shown?.reverse();

  useEffect(() => {
    const log = logRef.current;
    // Newest-first logs grow at the top, so only oldest-first logs follow the end.
    if (live && !newestFirst && log && stickToEnd.current) log.scrollTop = log.scrollHeight;
  }, [lines, live, newestFirst]);

  // Scrolling near the end reads the next page. Observing again after each page keeps reading while the end stays in view.
  useEffect(() => {
    const end = endRef.current;
    if (!canLoadMore || !end) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) onLoadMore();
      },
      { root: logRef.current, rootMargin: '200px' },
    );
    observer.observe(end);
    return () => observer.disconnect();
  }, [canLoadMore, onLoadMore, lines]);

  const failedStep = build?.status === 'failed' ? build.failedStep : undefined;

  // A finished failed build opens at its failed step.
  const scrolledToFailure = useRef(false);
  useEffect(() => {
    const log = logRef.current;
    if (live || !failedStep || !log || scrolledToFailure.current) return;
    const row = log.querySelector<HTMLElement>(`[data-step="${failedStep}"]`);
    if (!row) return;
    scrolledToFailure.current = true;
    log.scrollTop = row.offsetTop - log.offsetTop;
  }, [lines, live, failedStep]);

  const failure =
    build?.status === 'failed' && build.error
      ? build.failedStep
        ? `Step ${build.failedStep} failed: ${build.error}`
        : build.error
      : undefined;

  return (
    <div className="flex flex-col gap-2">
      {failure && (
        <Txt as="p" font="mono" variant="meta" className="whitespace-pre-wrap text-destructive-indicator">
          {failure}
        </Txt>
      )}
      {error && <Notice variant="destructive">{error}</Notice>}
      {shown === undefined ? (
        !error && (
          <span role="status" aria-label="Loading build log">
            <Skeleton aria-hidden className="h-24 w-full rounded-md" />
          </span>
        )
      ) : lines && lines.length > 0 ? (
        <div className="relative">
          <div
            ref={logRef}
            role="log"
            aria-label="Build log"
            className="max-h-96 overflow-auto rounded-md bg-card pb-2 font-mono text-caption"
            onScroll={event => {
              const log = event.currentTarget;
              stickToEnd.current = log.scrollHeight - log.scrollTop - log.clientHeight <= STICK_TO_END_PX;
              setAtEnd(stickToEnd.current);
            }}
          >
            <div className="w-max min-w-full">
              {(columns.time || columns.level) && (
                <div className="sticky top-0 z-10 flex items-center gap-3 border-b border-border bg-card px-3 py-1 font-sans text-muted-foreground select-none">
                  {columns.time && (
                    <button
                      type="button"
                      className="flex w-16 shrink-0 items-center justify-end gap-1 font-medium text-foreground"
                      aria-label={newestFirst ? 'Time, newest first' : 'Time, oldest first'}
                      onClick={() => setNewestFirst(value => !value)}
                    >
                      Time
                      {newestFirst ? <ArrowUp className="size-icon-xs" /> : <ArrowDown className="size-icon-xs" />}
                    </button>
                  )}
                  {columns.level && (
                    <span className="flex w-16 shrink-0 items-center gap-1">
                      Level
                      <DropdownMenu>
                        <DropdownMenu.Trigger
                          variant="ghost"
                          size="icon-sm"
                          tooltip="Filter by level"
                          aria-label={`Min level: ${minLevel.toUpperCase()}`}
                        >
                          <ListFilter />
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Content>
                          <DropdownMenu.RadioGroup
                            value={minLevel}
                            onValueChange={value => setMinLevel(value as Level)}
                          >
                            {LEVELS.map(level => (
                              <DropdownMenu.RadioItem key={level} value={level}>
                                <Badge size="sm" variant={LEVEL_BADGE[level]}>
                                  {level.toUpperCase()}
                                </Badge>
                              </DropdownMenu.RadioItem>
                            ))}
                          </DropdownMenu.RadioGroup>
                        </DropdownMenu.Content>
                      </DropdownMenu>
                    </span>
                  )}
                  <span>Message</span>
                  <span className="sticky right-0 ml-auto bg-card">
                    <DropdownMenu>
                      <DropdownMenu.Trigger variant="ghost" size="icon-sm" aria-label="Build log actions">
                        <EllipsisVertical />
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Content align="end">
                        <DropdownMenu.Item onClick={() => copyLog()}>Copy log</DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu>
                  </span>
                </div>
              )}
              {shown.map(({ line, number }) => (
                <BuildLogRow
                  key={number}
                  number={number}
                  line={line}
                  startedAt={startedAt}
                  failedStep={failedStep}
                  columns={columns}
                  running={line === running}
                />
              ))}
              {shown.length === 0 && (
                <Txt as="p" variant="meta" tone="muted" className="px-3 py-2 font-sans">
                  No lines at this level.
                </Txt>
              )}
              <span ref={endRef} aria-hidden />
            </div>
          </div>
          {!atEnd && (
            <Button
              variant="default"
              size="icon-sm"
              tooltip="Scroll to the end"
              aria-label="Scroll to the end"
              className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-card shadow-md"
              onClick={() => {
                const log = logRef.current;
                if (!log) return;
                stickToEnd.current = true;
                setAtEnd(true);
                log.scrollTo({ top: log.scrollHeight, behavior: 'smooth' });
              }}
            >
              <ArrowDown />
            </Button>
          )}
        </div>
      ) : (
        <Txt as="p" variant="meta" tone="muted">
          {live ? 'Waiting for the build log…' : 'No logs for this build.'}
        </Txt>
      )}
    </div>
  );
}

/**
 * One log line on one row, like E2B's build log: seconds since the first
 * line, the clock time, the level and the message, without wrapping. A step
 * starts with a bold header (muted when cached), its output sits under it with
 * stderr tinted, and the failed step is marked.
 */
function BuildLogRow({
  number,
  line,
  startedAt,
  failedStep,
  columns,
  running,
}: {
  number: number;
  line: BuildLogLine;
  /** The step is the build's current one and hasn't printed its result yet. */
  running: boolean;
  startedAt: number | undefined;
  failedStep: string | undefined;
  /** Which columns the log has, so every row keeps them aligned. */
  columns: { time: boolean; level: boolean; label: boolean };
}) {
  const header = line.kind === 'step';
  const failed = header && !line.cached && line.step !== undefined && line.step.index === failedStep;
  const level = levelRank(line.level) >= 0 ? (line.level as Level) : undefined;
  const elapsed =
    line.at !== undefined && startedAt !== undefined ? `${((line.at - startedAt) / 1000).toFixed(1)}s` : undefined;
  return (
    <div
      data-line={number}
      data-step={header && !line.cached ? line.step?.index : undefined}
      className={cn(
        'flex items-center gap-3 px-3 py-1 whitespace-pre',
        header && !line.cached && 'font-semibold text-foreground',
        level === 'debug' && 'text-muted-foreground',
        level === 'warn' && 'text-warning-indicator',
        (line.kind === 'stderr' || level === 'error') && 'text-destructive-indicator',
        failed && 'bg-destructive-subtle text-destructive-indicator',
      )}
    >
      {columns.time && (
        <span className="w-16 shrink-0 text-right">
          {line.at !== undefined && elapsed !== undefined && <LogTime at={line.at} elapsed={elapsed} />}
        </span>
      )}
      {columns.level && (
        <span aria-hidden className={cn('w-16 shrink-0 font-semibold select-none', level && LEVEL_TEXT[level])}>
          {level?.toUpperCase()}
        </span>
      )}
      {columns.label && (
        <span
          aria-hidden={!header}
          className={cn('w-20 shrink-0 font-normal text-muted-foreground', !header && 'invisible')}
        >
          {line.label}
        </span>
      )}
      {header && line.cached && <span className="shrink-0 font-semibold text-badge-green-foreground">CACHED</span>}
      {line.paired && line.result?.error ? (
        <span className="font-normal text-destructive-indicator">{line.result.error}</span>
      ) : line.result ? (
        <RepoResultText result={line.result} />
      ) : header && line.repoStep ? (
        <RepoStepText step={line.repoStep} outcome={line.outcome} running={running && !line.outcome} />
      ) : (
        <span>{line.text}</span>
      )}
    </div>
  );
}

/** Seconds since the build log started; hovering shows how long ago it was and the UTC time. */
function LogTime({ at, elapsed }: { at: number; elapsed: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            aria-hidden
            className="font-normal text-muted-foreground select-none before:content-[attr(data-elapsed)]"
            data-elapsed={elapsed}
          />
        }
      />
      <TooltipContent side="right">
        <span className="flex flex-col gap-1">
          <span className="text-muted-foreground">{formatTimeAgo(at)}</span>
          <span className="flex gap-3">
            <span className="text-muted-foreground">UTC</span>
            <span className="font-mono">{formatUtcTime(at)}</span>
          </span>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

const RESULT_STEP: Record<string, { ok: string; failed: string }> = {
  clone: { ok: 'cloned', failed: 'clone failed' },
  checkout: { ok: 'checked out the commit', failed: "couldn't check out the commit" },
  setup: { ok: 'setup command finished', failed: 'setup command failed' },
};

/** `owner/name` of a clone URL, such as `mastra-ai/mastra`. */
function repoName(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, '').replace(/\.git$/, '');
}

/** A repository step's outcome, in place of the raw result line. */
function RepoResultText({ result }: { result: NonNullable<BuildLogLine['result']> }) {
  const ok = result.status === 'ok';
  const words =
    ok && result.step === 'clone' && result.url
      ? `Cloned ${repoName(result.url)}${result.path ? ` into ${result.path}` : ''}`
      : `${result.repo} ${RESULT_STEP[result.step]?.[result.status] ?? `${result.step} ${ok ? 'finished' : 'failed'}`}`;
  return (
    <span className={cn('font-semibold', ok ? 'text-badge-green-foreground' : 'text-destructive-indicator')}>
      {ok ? '✓' : '✗'} {words}
      {result.error && <span className="font-normal">: {result.error}</span>}
    </span>
  );
}

const shortSha = (sha: string | undefined) => (sha && /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 7) : (sha ?? ''));

/** A build helper step in words, with how it went once its result line arrived. */
function RepoStepText({
  step,
  outcome,
  running,
}: {
  step: NonNullable<BuildLogLine['repoStep']>;
  outcome: BuildLogLine['outcome'];
  running: boolean;
}) {
  const repo = step.repo ?? '';
  const name = step.action === 'clone' && step.args[0] ? repoName(step.args[0]) : repo;
  const into = outcome?.path ? ` into ${outcome.path}` : '';
  const sha = shortSha(step.args[1]);
  const command = step.action === 'setup' ? step.args[0] : undefined;
  const ok = outcome?.status === 'ok';
  const failed = outcome?.status === 'failed';
  const words: Record<string, { running: string; ok: string; failed: string }> = {
    clone: { running: `Cloning ${name}`, ok: `Cloned ${name}${into}`, failed: `Failed to clone ${name}${into}` },
    checkout: {
      running: `Checking out ${repo} @ ${sha}`,
      ok: `Checked out ${repo} @ ${sha}`,
      failed: `Failed to check out ${repo} @ ${sha}`,
    },
    setup: { running: `Setting up ${repo}`, ok: `Set up ${repo}`, failed: `Failed to set up ${repo}` },
  };
  const text = words[step.action];
  if (step.action === 'install') return <span>Install build helpers</span>;
  if (step.action === 'workspace-done') {
    // Records which workspace setup commands ran, so a session knows the build finished.
    return <span className="font-normal text-muted-foreground">Finish workspace setup</span>;
  }
  if (step.action === 'done') {
    // Records that every step of the repository ran, whatever their outcome; the steps above say how they went.
    return <span className="font-normal text-muted-foreground">Finish {repo}</span>;
  }
  if (!text) return <span>{`${step.action} ${repo}`}</span>;
  return (
    <span
      className={cn(
        'flex items-center gap-2',
        ok && 'text-badge-green-foreground',
        failed && 'text-destructive-indicator',
      )}
    >
      {(running || ok || failed) && (
        <span className="inline-flex w-4 justify-center">
          {running ? (
            <Spinner size="sm" aria-label="Running" />
          ) : ok ? (
            <Check aria-hidden className="size-icon-sm text-badge-green-foreground" strokeWidth={3} />
          ) : (
            <X aria-hidden className="size-icon-sm text-destructive-indicator" strokeWidth={3} />
          )}
        </span>
      )}
      <span>
        {failed ? text.failed : ok ? text.ok : running ? text.running : text.ok.replace(/ into .*$/, '')}
        {command && <span className="font-normal">: {command}</span>}
      </span>
    </span>
  );
}
