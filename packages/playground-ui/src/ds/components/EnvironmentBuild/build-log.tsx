import {
  Check,
  CircleAlert,
  FolderGit2,
  Gauge,
  HardDrive,
  PackageCheck,
  ScrollText,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { z } from 'zod/v4';
import { pairRepoResults, parseBuildLogLine } from './build-log-line';
import type { BuildLogLine } from './build-log-line';
import type { EnvironmentBuild } from './environment-build';
import { LogView } from '@/domains/logs/components/log-view';
import type { LogViewListHandle } from '@/domains/logs/components/log-view';
import type { LogLevel, LogViewLine } from '@/domains/logs/types';
import { Badge } from '@/ds/components/Badge';
import { stripAnsi } from '@/ds/components/LogStream';
import { Notice } from '@/ds/components/Notice';
import { Spinner } from '@/ds/components/Spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { IconZap } from '@/ds/icons/central/IconZap';
import { GithubIcon } from '@/ds/icons/GithubIcon';
import { GitlabIcon } from '@/ds/icons/GitlabIcon';
import { useLocalStorageState } from '@/hooks/use-local-storage-state';
import { cn } from '@/lib/utils';

const LEVELS = ['debug', 'info', 'warn', 'error'] as const satisfies readonly LogLevel[];
/** The levels the reader shows, kept across builds and visits. */
const LEVELS_STORAGE_KEY = 'mastra:environment-build-log:levels';

const ESC = String.fromCharCode(27);
const muted = (text: string) => `${ESC}[90m${text}${ESC}[39m`;
const cachedMark = `${ESC}[1;32mCACHED${ESC}[0m`;

interface BuildLogViewLine extends LogViewLine {
  id: string;
  /** The builder step this line is, as `8/15`, so a failed build opens on it. */
  step?: string;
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

const shortSha = (sha: string | undefined) => (sha && /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 7) : (sha ?? ''));

/** A build helper step in words, with how it went once its result line arrived. */
function repoStepWords(
  step: NonNullable<BuildLogLine['repoStep']>,
  outcome: BuildLogLine['outcome'],
  running: boolean,
) {
  const repo = step.repo ?? '';
  const name = step.action === 'clone' && step.args[0] ? repoName(step.args[0]) : repo;
  const into = outcome?.path ? ` into ${outcome.path}` : '';
  const sha = shortSha(step.args[1]);
  const command = step.action === 'setup' && step.args[0] ? `: ${step.args[0]}` : '';
  if (step.action === 'install') return 'Install build helpers';
  if (step.action === 'workspace-done') return muted('Finish');
  if (step.action === 'workspace-setup') return `Setup ${step.args[0] ?? ''}`;
  if (step.action === 'done') return muted(`Finish ${repo}`);
  const words: Record<string, { running: string; ok: string; failed: string; plain: string }> = {
    clone: {
      running: `Cloning ${name}`,
      ok: `Cloned ${name}${into}`,
      failed: `Failed to clone ${name}${into}`,
      plain: `Clone ${name}`,
    },
    checkout: {
      running: `Checking out ${repo} @ ${sha}`,
      ok: `Checked out ${repo} @ ${sha}`,
      failed: `Failed to check out ${repo} @ ${sha}`,
      plain: `Check out ${repo} @ ${sha}`,
    },
    setup: {
      running: `Setting up ${repo}`,
      ok: `Set up ${repo}`,
      failed: `Failed to set up ${repo}`,
      plain: `Set up ${repo}`,
    },
  };
  const text = words[step.action];
  if (!text) return `${step.action} ${repo}`;
  const status = outcome?.status === 'failed' ? 'failed' : outcome ? 'ok' : running ? 'running' : 'plain';
  return `${text[status]}${command}`;
}

type StepState = 'running' | 'ok' | 'failed' | 'none';

/** What a repository step does, written after the repository's badge, in words for how far it got. */
const ACTIONS: Record<string, Record<StepState, string>> = {
  clone: { running: 'Cloning', ok: 'Cloned', failed: 'Failed to clone', none: 'Clone' },
  checkout: { running: 'Checking out', ok: 'Checked out', failed: 'Failed to check out', none: 'Check out' },
  setup: { running: 'Setup', ok: 'Setup', failed: 'Setup', none: 'Setup' },
  done: { running: 'Finish', ok: 'Finish', failed: 'Finish', none: 'Finish' },
};

/** Icons for E2B's own build phases, shown in the status slot in place of the phase's name. */
const PHASES: Record<string, { name: string; icon: ReactNode }> = {
  config: { name: 'Configure', icon: <ScrollText className="size-icon-sm" /> },
  certs: { name: 'Certificates', icon: <ShieldCheck className="size-icon-sm" /> },
  'resize-disk': { name: 'Resize disk', icon: <HardDrive className="size-icon-sm" /> },
  finalize: { name: 'Finalize', icon: <PackageCheck className="size-icon-sm" /> },
  optimize: { name: 'Optimize', icon: <Gauge className="size-icon-sm" /> },
};

type RepoInfo = { name: string; icon: ReactNode };

/** The repository as a badge: its host's icon and folder name, with its full name on hover. */
function RepoBadge({ dir, repo }: { dir: string; repo: RepoInfo | undefined }) {
  const badge = (
    <Badge size="xs" emphasis="subtle" icon={repo?.icon ?? <FolderGit2 />} className="mr-2 align-middle font-sans">
      {dir}
    </Badge>
  );
  if (!repo) return badge;
  return (
    <Tooltip>
      <TooltipTrigger render={badge} />
      <TooltipContent side="top">{repo.name}</TooltipContent>
    </Tooltip>
  );
}

/**
 * How a step went, in a fixed-width slot at the start of every step line so the step numbers line up.
 * A step with no outcome to show can put its own `idle` icon there instead, such as the cached mark.
 */
function StepStatus({ status, label, idle }: { status: StepState; label: string | undefined; idle?: ReactNode }) {
  const icon =
    status === 'running' ? (
      <Spinner size="sm" aria-label={label} />
    ) : status === 'ok' ? (
      <Check aria-label={label} className="size-icon-sm text-badge-green-foreground" strokeWidth={3} />
    ) : status === 'failed' ? (
      <X aria-label={label} className="size-icon-sm text-destructive-indicator" strokeWidth={3} />
    ) : (
      idle
    );
  return (
    <span className="mr-2 inline-flex w-4 shrink-0 justify-center">
      {icon && label && (
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex">{icon}</span>} />
          <TooltipContent side="top">{label}</TooltipContent>
        </Tooltip>
      )}
    </span>
  );
}

/** Setup lines read `Setup <command>` whatever happened, so their icon's tooltip says how it went. */
const SETUP_TOOLTIPS: Record<StepState, string> = {
  running: 'Running setup',
  ok: 'Setup succeeded',
  failed: 'Setup failed',
  none: 'Setup',
};

/** The tooltip on a step's status icon: what happened, with a failed setup's exit code. */
function statusLabel(status: StepState, step: BuildLogLine['repoStep'], outcome: BuildLogLine['outcome']) {
  const setup = step?.action === 'setup' || step?.action === 'workspace-setup' || step?.action === 'workspace-done';
  const words = setup ? SETUP_TOOLTIPS[status] : step ? ACTIONS[step.action]?.[status] : undefined;
  if (status === 'running') return words ?? 'Running';
  if (status === 'ok') return words ?? 'Succeeded';
  if (status === 'failed') {
    const code = outcome?.exitCode !== undefined ? ` with exit code ${outcome.exitCode}` : '';
    return `${words ?? 'Failed'}${code}`;
  }
  return undefined;
}

/** Seconds a running step has taken so far, ticking every tenth of a second. */
function RunningFor({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="ml-2 text-muted-foreground tabular-nums">{(Math.max(0, now - since) / 1000).toFixed(1)}s</span>
  );
}

/** A build step line: how it went, its number, and for a repository step the repository's badge before what it did. */
function StepContent({
  label,
  cached,
  step,
  outcome,
  running,
  stopped,
  repo,
  text,
  at,
  phase,
}: {
  label: string | undefined;
  cached: boolean;
  step: BuildLogLine['repoStep'];
  outcome: BuildLogLine['outcome'];
  running: boolean;
  /** The build failed while this step ran, before it reported how it went. */
  stopped: boolean;
  repo: RepoInfo | undefined;
  text: string;
  at: number | undefined;
  /** A named E2B phase (`resize-disk`, `finalize`, …) with an icon, shown instead of its name. */
  phase?: { name: string; icon: ReactNode };
}) {
  const repoStep = step && step.action in ACTIONS ? step : undefined;
  const setupStep = step?.action === 'workspace-setup' || step?.action === 'workspace-done';
  // A workspace setup command prints no result line: one that ran, isn't running and didn't stop the build succeeded.
  const status =
    outcome?.status === 'failed' || stopped
      ? 'failed'
      : outcome
        ? 'ok'
        : running
          ? 'running'
          : setupStep && !cached
            ? 'ok'
            : 'none';
  return (
    <span
      className={cn(
        'inline-flex items-center',
        repoStep?.action === 'done' && 'text-muted-foreground',
        status === 'failed' && 'text-destructive-indicator',
      )}
    >
      <StepStatus
        status={status}
        label={
          stopped && !outcome
            ? 'The build stopped during this step'
            : cached && status === 'none'
              ? 'Cached'
              : phase && status === 'none'
                ? phase.name
                : statusLabel(status, step, outcome)
        }
        idle={
          cached ? (
            <IconZap aria-label="Cached" className="size-icon-sm text-badge-green-foreground" />
          ) : phase ? (
            <span aria-label={phase.name} className="inline-flex text-muted-foreground">
              {phase.icon}
            </span>
          ) : undefined
        }
      />
      {label && !phase && <span className="mr-2 text-muted-foreground">{label}</span>}
      {repoStep ? (
        <>
          <RepoBadge dir={repoStep.repo ?? ''} repo={repo} />
          <span>
            {/* A step the build died in never reported, so say what it was doing rather than that it failed. */}
            {stopped && !outcome
              ? `Stopped while ${(repoStep.action === 'setup' ? SETUP_TOOLTIPS : ACTIONS[repoStep.action])?.running.toLowerCase()}`
              : ACTIONS[repoStep.action]?.[status]}
          </span>
          {repoStep.action === 'clone' && outcome?.path && (
            <>
              <span>&nbsp;into</span>
              <Badge size="xs" emphasis="outline" className="ml-2 font-mono">
                {outcome.path}
              </Badge>
            </>
          )}
          {repoStep.action === 'checkout' && <span>&nbsp;@ {shortSha(repoStep.args[1])}</span>}
          {repoStep.action === 'setup' && repoStep.args[0] && (
            <Badge size="xs" emphasis="outline" className="ml-2 font-mono">
              {repoStep.args[0]}
            </Badge>
          )}
        </>
      ) : setupStep ? (
        <span className={cn('inline-flex items-center', step.action === 'workspace-done' && 'text-muted-foreground')}>
          {step.action === 'workspace-done' ? (
            <span>Finish</span>
          ) : (
            <>
              <span>Setup</span>
              <Badge size="xs" emphasis="outline" className="ml-2 font-mono">
                {step.args[0]}
              </Badge>
            </>
          )}
        </span>
      ) : (
        <span>{text}</span>
      )}
      {status === 'running' && at !== undefined && <RunningFor since={at} />}
    </span>
  );
}

/** A green ✓ or red ✗ once a repository step's result arrived, written in ANSI so it sits after the step label. */
function stepMark(outcome: BuildLogLine['outcome']): string {
  if (outcome?.status === 'ok') return `${ESC}[1;32m✓${ESC}[0m `;
  if (outcome?.status === 'failed') return `${ESC}[1;31m✗${ESC}[0m `;
  return '';
}

/** The icon for a repository hosted at `url`: GitHub, GitLab, or a plain git folder for any other host. */
function hostIcon(url: string): ReactNode {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    return <FolderGit2 />;
  }
  if (host === 'github.com' || host.endsWith('.github.com')) return <GithubIcon />;
  if (host === 'gitlab.com' || host.includes('gitlab')) return <GitlabIcon />;
  return <FolderGit2 />;
}

/** One parsed build log line as a LogView line: its step label, CACHED mark, and repository steps in words. */
function toViewLine(
  line: BuildLogLine,
  number: number,
  running: boolean,
  repos: Map<string, RepoInfo>,
  stepFailed: boolean,
  stopped: boolean,
  /** A later line of the same named phase, which reads as output under the phase's first line. */
  continues: boolean,
): BuildLogViewLine {
  const level = (LEVELS as readonly string[]).includes(line.level ?? '') ? (line.level as LogLevel) : undefined;
  const base = {
    id: String(number),
    ...(line.at !== undefined ? { timestamp: new Date(line.at) } : {}),
    ...(level ? { level } : {}),
  };
  const header = line.kind === 'step';
  // A numbered step reads as `9/14`; a named phase keeps its name, like `Base`.
  const label = line.step ? `${line.step.index}/${line.step.total}` : line.label;
  const prefix = [header && label && muted(label), header && line.cached && cachedMark].filter(Boolean).join(' ');
  const withPrefix = (text: string) => (prefix ? `${prefix} ${text}` : text);
  const stepId = line.step ? `${line.step.index}/${line.step.total}` : undefined;

  if (line.paired && line.result?.error) return { ...base, level: 'error', message: line.result.error };
  // A failed setup's exit code reads as the last line of its output, like a terminal would end.
  if (line.paired && line.result?.exitCode !== undefined) {
    const message = `Setup command exited with code ${line.result.exitCode}`;
    return {
      ...base,
      message,
      content: (
        <span className="inline-flex items-center self-stretch">
          <span className="mr-2 inline-flex w-4 shrink-0 justify-center self-stretch">
            <span aria-hidden className="border-l border-border" />
          </span>
          <span className="text-destructive-indicator">{message}</span>
        </span>
      ),
    };
  }
  if (line.result) {
    const ok = line.result.status === 'ok';
    const words =
      ok && line.result.step === 'clone' && line.result.url
        ? `Cloned ${repoName(line.result.url)}${line.result.path ? ` into ${line.result.path}` : ''}`
        : `${line.result.repo} ${RESULT_STEP[line.result.step]?.[line.result.status] ?? line.result.step}`;
    return {
      ...base,
      message: `${stepMark(line.result)}${words}${line.result.error ? `: ${line.result.error}` : ''}`,
    };
  }
  // A step's output lines up under the step's number, beside a guide line in the status slot. Tools also write
  // progress to stderr, so stderr reads as a warning unless its step failed, and its icon says where it came from.
  if (line.kind === 'stdout' || line.kind === 'stderr') {
    const stderr = line.kind === 'stderr';
    const tone = stepFailed ? 'text-destructive-indicator' : 'text-warning-indicator';
    return {
      ...base,
      message: line.text,
      content: (
        <span className="inline-flex items-center self-stretch">
          <span className="mr-2 inline-flex w-4 shrink-0 justify-center self-stretch">
            {stderr ? (
              <Tooltip>
                <TooltipTrigger
                  render={<CircleAlert aria-label="Written to stderr" className={cn('size-icon-sm', tone)} />}
                />
                <TooltipContent side="top">Written to stderr</TooltipContent>
              </Tooltip>
            ) : (
              <span aria-hidden className="border-l border-border" />
            )}
          </span>
          <span className={cn(stderr && tone)}>{line.text}</span>
        </span>
      ),
    };
  }
  if (!header && !continues) {
    // Lines outside any step (`Build finished, took 35s`) start where step text starts, past the status slot.
    return {
      ...base,
      message: line.text,
      content: (
        <span className="inline-flex items-center">
          <span className="mr-2 inline-flex w-4 shrink-0" />
          <span>{line.text}</span>
        </span>
      ),
    };
  }
  if (continues) {
    return {
      ...base,
      message: withPrefix(line.text),
      content: (
        <span className="inline-flex items-center self-stretch">
          <span className="mr-2 inline-flex w-4 shrink-0 justify-center self-stretch">
            <span aria-hidden className="border-l border-border" />
          </span>
          <span>{line.text}</span>
        </span>
      ),
    };
  }
  const phase = !line.step && line.label ? PHASES[line.label.toLowerCase()] : undefined;
  const stepRunning = running && !line.outcome;
  const words = line.repoStep ? repoStepWords(line.repoStep, line.outcome, stepRunning) : line.text;
  return {
    ...base,
    ...(stepId ? { step: stepId } : {}),
    message: withPrefix(words),
    content: (
      <StepContent
        label={label}
        cached={line.cached === true}
        step={line.repoStep}
        outcome={line.outcome}
        running={stepRunning}
        stopped={stopped}
        repo={line.repoStep?.repo ? repos.get(line.repoStep.repo) : undefined}
        text={line.repoStep ? stripAnsi(words) : line.text}
        at={line.at}
        phase={phase}
      />
    ),
  };
}

/**
 * A build's failure reason and log, in the shared LogView. While the build runs, new lines append
 * and the log follows them. A finished build's log loads a page at a time as the reader reaches its end.
 */
export function EnvironmentBuildLog({
  build,
  lines,
  live,
  caughtUp,
  error,
  onLoadMore,
  focusRepo,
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
  onLoadMore: () => Promise<unknown> | void;
  /** A repository's clone directory: the log opens at that repository's failed step, or else its setup step. */
  focusRepo?: string;
}) {
  const listRef = useRef<LogViewListHandle>(null);
  const buildFailed = build?.status === 'failed';
  const reportedStep = buildFailed ? build.failedStep : undefined;
  const [levels, setLevels] = useLocalStorageState<LogLevel[]>({
    initialKey: LEVELS_STORAGE_KEY,
    defaultValue: ['info', 'warn', 'error'],
    schema: z.array(z.enum(LEVELS)),
  });
  const { viewLines, focusId, focusFailed } = useMemo(() => {
    if (!lines) return { viewLines: undefined, focusId: undefined, focusFailed: false };
    const parsed = pairRepoResults(lines.map(parseBuildLogLine));
    const lastStep = parsed.findLast(line => line.kind === 'step');
    const running = live ? lastStep : undefined;
    // The step a failed build stopped in: the one it names, or else the last one to start.
    const stoppedIn = reportedStep
      ? parsed.findLast(line => line.kind === 'step' && String(line.step?.index) === reportedStep.split('/')[0])
      : lastStep;
    const stopped = !live && buildFailed && !stoppedIn?.outcome ? stoppedIn : undefined;
    // Each repository's owner/name, from the clone or checkout step that names its URL.
    const repos = new Map<string, RepoInfo>();
    for (const { repoStep } of parsed) {
      const url = repoStep?.args[0];
      if (repoStep?.repo && (repoStep.action === 'clone' || repoStep.action === 'checkout') && url) {
        repos.set(repoStep.repo, { name: repoName(url), icon: hostIcon(url) });
      }
    }
    // Whether the step each line belongs to failed, so its stderr reads as the error.
    let step: BuildLogLine | undefined;
    const failedStep = parsed.map(line => {
      if (line.kind === 'step') step = line;
      return step?.outcome?.status === 'failed';
    });
    // Later lines of a named phase (`[resize-disk] resize-disk: free …`) sit under its first line.
    // E2B prints a phase's details either tagged with the phase or as a plain line that starts with its name.
    let phase: BuildLogLine | undefined;
    const continues = parsed.map(line => {
      const previous = phase;
      if (line.kind === 'step') phase = line;
      const name = previous && !previous.step ? previous.label?.toLowerCase() : undefined;
      if (!name || !(name in PHASES)) return false;
      if (line.kind === 'step') return !line.step && line.label === previous?.label;
      return line.kind === 'plain' && line.text.toLowerCase().startsWith(`${name}:`);
    });
    // Line ids are 1-based positions in `parsed`.
    const repoSteps = focusRepo
      ? parsed.flatMap((line, index) =>
          line.kind === 'step' && line.repoStep?.repo === focusRepo ? [{ line, id: String(index + 1) }] : [],
        )
      : [];
    const focus =
      repoSteps.find(({ line }) => line.outcome?.status === 'failed') ??
      repoSteps.find(({ line }) => line.repoStep?.action === 'setup') ??
      repoSteps[0];
    const view = parsed
      .map((line, index) => ({
        line,
        view: toViewLine(
          line,
          index + 1,
          line === running,
          repos,
          failedStep[index] === true,
          line === stopped,
          continues[index] === true,
        ),
      }))
      .filter(
        ({ line }) =>
          !line.paired ||
          (line.result?.status === 'failed' && (line.result.error || line.result.exitCode !== undefined)),
      )
      .map(({ view }) => view);
    return { viewLines: view, focusId: focus?.id, focusFailed: focus?.line.outcome?.status === 'failed' };
  }, [lines, live, buildFailed, reportedStep, focusRepo]);
  // Times read as seconds since the log's first line, like the build's own clock.
  const startedAt = useMemo(() => {
    const first = viewLines?.find(line => line.timestamp)?.timestamp;
    return first instanceof Date ? first : undefined;
  }, [viewLines]);
  const shown = useMemo(
    () => viewLines?.filter(line => !line.level || levels.includes(line.level)),
    [viewLines, levels],
  );
  const logIdMap = useMemo(() => new Map(shown?.map(line => [line, line.id])), [shown]);

  const failedStep = build?.status === 'failed' ? build.failedStep : undefined;
  // A finished log opens at the repository it was asked for, or else a failed build's failed step.
  const canLoadMore = !live && !caughtUp && lines !== undefined;
  // A repository's later steps may be on a later page: read on until its failure turns up or the log ends.
  const readingForRepo = focusRepo !== undefined && !focusFailed && canLoadMore;
  const scrolledToFailure = useRef(false);
  useEffect(() => {
    if (live || readingForRepo || scrolledToFailure.current) return;
    const failedIndex = failedStep?.split('/')[0];
    const line = focusId
      ? shown?.find(candidate => candidate.id === focusId)
      : failedIndex
        ? shown?.find(candidate => candidate.step?.split('/')[0] === failedIndex)
        : undefined;
    if (!line) return;
    scrolledToFailure.current = true;
    listRef.current?.scrollToLog(line.id);
  }, [shown, live, readingForRepo, failedStep, focusId]);
  useEffect(() => {
    if (readingForRepo) void onLoadMore();
  }, [readingForRepo, lines?.length, onLoadMore]);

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
      {error && (
        <Notice
          variant="destructive"
          action={
            lines === undefined ? <Notice.Button onClick={() => void onLoadMore()}>Retry</Notice.Button> : undefined
          }
        >
          {error}
        </Notice>
      )}
      {!(error && shown === undefined) && (
        <LogView label="Build log" className="h-96">
          <LogView.Header>
            <LogView.LevelToggles levels={LEVELS} value={levels} onValueChange={setLevels} />
            <LogView.Actions>
              {lines && <LogView.Count count={lines.length} />}
              <LogView.Copy content={lines?.join('\n') ?? ''} />
            </LogView.Actions>
          </LogView.Header>
          {shown === undefined ? (
            <LogView.Skeleton />
          ) : lines && lines.length === 0 ? (
            <LogView.Fill>
              <Txt variant="body-sm" tone="muted" className="px-3 py-2">
                {live ? 'Waiting for the build to print its first line.' : 'No logs for this build.'}
              </Txt>
            </LogView.Fill>
          ) : (
            <LogView.List
              ref={listRef}
              logs={shown}
              logIdMap={logIdMap}
              order="oldest-first"
              timeSince={startedAt}
              wrap={false}
              nextPage={live ? 'older' : 'newer'}
              hasNextPage={canLoadMore}
              onFetchNextPage={async () => onLoadMore()}
              scrollToBottom
            />
          )}
        </LogView>
      )}
    </div>
  );
}
