import type { EnvironmentBuild } from '@mastra/playground-ui/components/EnvironmentBuild';
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { server } from '../../../../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '../../../../../../e2e/ui/render';
import type { FactoryEnvironmentPatch, FactoryEnvironmentPayload } from '../../../workspaces/services/environment';
import { FactoryManagementSection } from '../FactoryManagementSection';
import {
  buildHistory,
  buildTriggers,
  customEnvironment,
  e2bEnvironment,
  environmentPayload,
  FACTORY_ID,
} from './fixtures/environment';

// jsdom has no layout; without a sized scroll container the build log's virtualized list renders no rows.
beforeAll(() => {
  class ResizeObserverStub {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const size = [{ inlineSize: 1200, blockSize: 800 }];
      this.callback(
        [
          {
            target,
            contentRect: new DOMRect(0, 0, 1200, 800),
            borderBoxSize: size,
            contentBoxSize: size,
            devicePixelContentBoxSize: size,
          },
        ],
        this,
      );
    }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverStub;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 800));
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
  Element.prototype.getAnimations ??= () => [];
});

const ENVIRONMENT_URL = `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/environment`;

function useFactory() {
  server.use(
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({ projects: [{ id: FACTORY_ID, name: 'Acme', repositories: [] }] }),
    ),
  );
}

function useEnvironment(holder: { environment: FactoryEnvironmentPayload }) {
  const reads = { count: 0 };
  server.use(
    http.get(ENVIRONMENT_URL, () => {
      reads.count += 1;
      return HttpResponse.json({ environment: holder.environment });
    }),
  );
  return reads;
}

function recordPatches(holder: { environment: FactoryEnvironmentPayload }) {
  const patches: FactoryEnvironmentPatch[] = [];
  server.use(
    http.patch<never, FactoryEnvironmentPatch>(ENVIRONMENT_URL, async ({ request }) => {
      const patch = await request.json();
      patches.push(patch);
      const schedule = patch.buildTriggers?.schedule;
      if (schedule && holder.environment.buildTriggers) {
        holder.environment = {
          ...holder.environment,
          buildTriggers: {
            ...holder.environment.buildTriggers,
            schedule: {
              ...holder.environment.buildTriggers.schedule,
              enabled: schedule.enabled,
              ...(schedule.cron ? { cron: schedule.cron } : {}),
            },
          },
        };
      }
      return HttpResponse.json({ environment: holder.environment });
    }),
  );
  return patches;
}

function renderEnvironmentSettings(search = '') {
  return renderWithProviders(
    <MemoryRouter initialEntries={[`/factories/${FACTORY_ID}/settings/factory${search}`]}>
      <Routes>
        <Route path="/factories/:factoryId/settings/factory" element={<FactoryManagementSection />} />
      </Routes>
      <Toaster position="bottom-right" />
    </MemoryRouter>,
  );
}

/** A row's message cell as the reader sees it: each piece of text, a space apart. */
function messageText(row: Element) {
  const cell = row.lastElementChild;
  if (!cell) return '';
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  const pieces: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) pieces.push(node.textContent ?? '');
  return pieces.join(' ').replace(/\s+/g, ' ').trim();
}

/** The build log's rows, top to bottom, each as its message. */
function logMessages(view: HTMLElement) {
  return [...view.querySelectorAll('[data-index]')].map(messageText);
}

/** The build log row whose message holds the given text. */
function logRow(view: HTMLElement, text: string) {
  return [...view.querySelectorAll('[data-index]')].find(row => messageText(row).includes(text));
}

/** A level's show/hide toggle in the build log header. */
function levelToggle(level: string) {
  return within(screen.getByRole('group', { name: 'Log levels' })).getByRole('button', { name: level });
}

describe('Environment builds', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('shows no build blocks for a sandbox without the builds capability', async () => {
    useFactory();
    useEnvironment({ environment: customEnvironment() });

    renderEnvironmentSettings();

    expect(await screen.findByRole('heading', { name: 'Environment' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /build now/i })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Builds' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Rebuild on push' })).toBeNull();
  });

  it('builds now from the Builds header, polls until ready, and shows only the latest build on platform', async () => {
    const holder = { environment: environmentPayload() };
    useFactory();
    const reads = useEnvironment(holder);
    let posts = 0;
    let historyReads = 0;
    const statuses: EnvironmentBuild['status'][] = ['building', 'ready'];
    server.use(
      http.post(`${ENVIRONMENT_URL}/build`, () => {
        posts += 1;
        holder.environment = {
          ...holder.environment,
          build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' },
        };
        return HttpResponse.json({ outcome: 'started', buildId: 'bld-1', templateId: 'tpl-1' });
      }),
      http.get(`${ENVIRONMENT_URL}/builds`, () => {
        historyReads += 1;
        return HttpResponse.json({ error: 'no_history' }, { status: 404 });
      }),
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        // Status polls move the build along; the open row's log reads only see where it is.
        const logRead = new URL(request.url).searchParams.has('logsOffset');
        const status = !logRead && statuses.length > 1 ? statuses.shift()! : statuses[0];
        return HttpResponse.json({ build: { buildId: params.buildId, status, templateId: 'tpl-1' } });
      }),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Build now' }));

    expect(await screen.findByText('Build started')).toBeInTheDocument();
    expect(posts).toBe(1);
    // The header badge and the Latest build row both carry the status.
    expect(await screen.findAllByText('Building')).toHaveLength(2);
    window.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(screen.getAllByText('Ready')).toHaveLength(2), { timeout: 5_000 });
    const readsAtReady = reads.count;
    holder.environment = { ...holder.environment, activeTemplateId: 'tpl-1' };
    await waitFor(() => expect(reads.count).toBeGreaterThan(readsAtReady), { timeout: 8_000 });
    const readsAtPin = reads.count;
    await new Promise(resolve => setTimeout(resolve, 6_000));
    expect(reads.count).toBe(readsAtPin);
    expect(historyReads).toBe(0);
    expect(screen.getByRole('heading', { name: 'Builds' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Latest build' })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Latest build' })).toHaveTextContent('Ready');
    expect(screen.queryByRole('button', { name: /^Build tpl/ })).toBeNull();
  }, 25_000);

  it('patches the push trigger and its debounce, and the cron schedule', async () => {
    const holder = {
      environment: environmentPayload({
        buildTriggers: buildTriggers({ push: { enabled: true, debounceMinutes: 10 } }),
      }),
    };
    useFactory();
    useEnvironment(holder);
    const patches = recordPatches(holder);

    renderEnvironmentSettings();
    const user = userEvent.setup();

    const pushSwitch = await screen.findByRole('switch', { name: 'Rebuild on push' });
    expect(pushSwitch).toBeChecked();
    await user.click(pushSwitch);
    await waitFor(() => expect(patches).toEqual([{ buildTriggers: { push: { enabled: false } } }]));

    const debounce = screen.getByRole('spinbutton', { name: 'Build debounce in minutes' });
    await user.clear(debounce);
    await user.type(debounce, '30{Enter}');
    await waitFor(() => expect(patches.at(-1)).toEqual({ buildTriggers: { push: { debounceMinutes: 30 } } }));

    await user.clear(debounce);
    await user.type(debounce, '5000{Enter}');
    expect(await screen.findByText('Enter a whole number between 0 and 1440')).toBeInTheDocument();
    expect(patches).toHaveLength(2);

    await user.click(screen.getByRole('combobox', { name: 'Build frequency' }));
    await user.click(await screen.findByRole('option', { name: 'Daily' }));
    await waitFor(() =>
      expect(patches.at(-1)).toEqual({ buildTriggers: { schedule: { enabled: true, cron: '0 3 * * *' } } }),
    );
  });

  it('offers the build debounce with push rebuilds off, since session starts use it too', async () => {
    const holder = {
      environment: environmentPayload({
        buildTriggers: buildTriggers({ push: { enabled: false, debounceMinutes: 30 } }),
      }),
    };
    useFactory();
    useEnvironment(holder);
    const patches = recordPatches(holder);

    renderEnvironmentSettings();
    const user = userEvent.setup();

    const debounce = await screen.findByRole('spinbutton', { name: 'Build debounce in minutes' });
    expect(debounce).toHaveValue(30);
    await user.clear(debounce);
    await user.type(debounce, '45{Enter}');
    await waitFor(() => expect(patches).toEqual([{ buildTriggers: { push: { debounceMinutes: 45 } } }]));
  });

  it('explains and locks the schedule when the host has no schedules', async () => {
    const holder = {
      environment: environmentPayload({
        buildTriggers: buildTriggers({
          schedule: { enabled: false, cron: null, timezone: null, scheduleAvailable: false },
        }),
      }),
    };
    useFactory();
    useEnvironment(holder);

    renderEnvironmentSettings();

    expect(await screen.findByText(/Needs a storage adapter with schedules/)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Build frequency' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Rebuild on push' })).toBeEnabled();
  });

  it('edits an enabled schedule through the preset rows, and as a cron when custom', async () => {
    const holder = {
      environment: environmentPayload({
        buildTriggers: buildTriggers({
          schedule: { enabled: true, cron: '0 3 * * *', timezone: 'UTC', scheduleAvailable: true },
        }),
      }),
    };
    useFactory();
    useEnvironment(holder);
    const patches = recordPatches(holder);

    renderEnvironmentSettings();
    const user = userEvent.setup();

    const frequency = await screen.findByRole('combobox', { name: 'Build frequency' });
    expect(frequency).toHaveTextContent('Daily');
    expect(screen.getByText(/Rebuilds daily at 03:00 UTC/)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Build time' })).toHaveTextContent('03:00 UTC');
    expect(screen.queryByRole('combobox', { name: 'Build day' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Build schedule cron' })).toBeNull();

    await user.click(frequency);
    await user.click(await screen.findByRole('option', { name: 'Weekly' }));
    await waitFor(() =>
      expect(patches).toEqual([{ buildTriggers: { schedule: { enabled: true, cron: '0 3 * * 1' } } }]),
    );
    expect(await screen.findByRole('combobox', { name: 'Build day' })).toHaveTextContent('Monday');

    await user.click(screen.getByRole('combobox', { name: 'Build day' }));
    await user.click(await screen.findByRole('option', { name: 'Friday' }));
    await waitFor(() =>
      expect(patches.at(-1)).toEqual({ buildTriggers: { schedule: { enabled: true, cron: '0 3 * * 5' } } }),
    );

    await user.click(screen.getByRole('combobox', { name: 'Build time' }));
    await user.click(await screen.findByRole('option', { name: '22:00' }));
    await waitFor(() =>
      expect(patches.at(-1)).toEqual({ buildTriggers: { schedule: { enabled: true, cron: '0 22 * * 5' } } }),
    );

    await user.click(screen.getByRole('combobox', { name: 'Build frequency' }));
    await user.click(await screen.findByRole('option', { name: 'Custom' }));
    const cron = await screen.findByRole('textbox', { name: 'Build schedule cron' });
    expect(cron).toHaveValue('0 22 * * 5');
    await user.clear(cron);
    await user.type(cron, '0 */6 * * *{Enter}');
    await waitFor(() =>
      expect(patches.at(-1)).toEqual({ buildTriggers: { schedule: { enabled: true, cron: '0 */6 * * *' } } }),
    );
    expect(patches).toHaveLength(4);

    await user.click(screen.getByRole('combobox', { name: 'Build frequency' }));
    await user.click(await screen.findByRole('option', { name: 'Off' }));
    await waitFor(() => expect(patches.at(-1)).toEqual({ buildTriggers: { schedule: { enabled: false } } }));
  });

  it('lists the provider history, opens the failed newest build to its step, error and log, and opens others on click', async () => {
    const holder = { environment: e2bEnvironment() };
    useFactory();
    useEnvironment(holder);
    const logReads: string[] = [];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds`, () => HttpResponse.json({ builds: buildHistory() })),
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const buildId = String(params.buildId);
        const offset = Number(new URL(request.url).searchParams.get('logsOffset'));
        logReads.push(`${buildId}@${offset}`);
        if (buildId === 'tpl-1:bld-2') {
          const log = ['[builder 3/7] RUN pnpm install', '[stderr]: ERR_PNPM_FETCH 404'];
          return HttpResponse.json({
            build: {
              buildId,
              status: 'failed',
              error: 'failed to run command: exit status 1',
              failedStep: '3',
              logs: log.slice(offset),
            },
          });
        }
        return HttpResponse.json({ build: { buildId, status: 'ready', logs: offset === 0 ? ['done'] : [] } });
      }),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();

    const failed = await screen.findByRole('button', { name: 'Build tpl-1:bld-2' });
    const ready = screen.getByRole('button', { name: 'Build tpl-1:bld-1' });
    expect(within(failed).getByText('Failed')).toBeInTheDocument();
    expect(within(ready).getByText('Ready')).toBeInTheDocument();

    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(within(failed.parentElement as HTMLElement).getByRole('button', { name: 'Copy ID' }));
    expect(writeText).toHaveBeenCalledWith('tpl-1');
    expect(failed).toHaveAttribute('aria-expanded', 'true');
    expect(failed).toHaveAttribute('aria-expanded', 'true');
    expect(ready).toHaveAttribute('aria-expanded', 'false');
    expect(await screen.findByText('Step 3 failed: failed to run command: exit status 1')).toBeInTheDocument();
    const log = screen.getByRole('region', { name: 'Build log' });
    await waitFor(() => expect(logMessages(log)).toContain('ERR_PNPM_FETCH 404'));
    expect(logMessages(log)).toContain('3/7 RUN pnpm install');
    expect(
      within(logRow(log, 'RUN pnpm install') as HTMLElement).getByLabelText('The build stopped during this step'),
    ).toBeInTheDocument();
    expect(logReads).not.toContain('tpl-1:bld-1@0');

    await user.click(ready);
    expect(await screen.findByText('done')).toBeInTheDocument();
    expect(logReads).toContain('tpl-1:bld-1@0');

    await user.click(failed);
    expect(failed).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/ERR_PNPM_FETCH/)).toBeNull();
  });

  it('marks the step a build stopped in when the build failed without naming one', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const log = [
      '[2026-10-08T10:00:00.000Z] [info] [builder 1/3] RUN pnpm install',
      '[2026-10-08T10:00:05.000Z] [info] [builder 2/3] RUN pnpm build',
      '[2026-10-08T10:00:09.000Z] [error] Build failed: An internal error occurred.',
    ];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : log.slice(Number(offset));
        return HttpResponse.json({
          build: {
            buildId: params.buildId,
            status: 'failed',
            error: 'An internal error occurred.',
            ...(logs ? { logs } : {}),
          },
        });
      }),
    );

    renderEnvironmentSettings();

    const view = await screen.findByRole('region', { name: 'Build log' });
    await waitFor(() => expect(logMessages(view)).toContain('2/3 RUN pnpm build'));
    expect(
      within(logRow(view, 'RUN pnpm build') as HTMLElement).getByLabelText('The build stopped during this step'),
    ).toBeInTheDocument();
    expect(
      within(logRow(view, 'RUN pnpm install') as HTMLElement).queryByLabelText('The build stopped during this step'),
    ).toBeNull();
  });

  it('says a repository step was stopped, not that it failed, when the build died in it', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const log = [
      "[2026-10-08T10:00:00.000Z] [info] [builder 5/14] RUN sh .mastra-sandbox/mastra-repo clone hello 'https://github.com/octocat/hello'",
      '[2026-10-08T10:00:01.000Z] [error] Build failed: An internal error occurred.',
    ];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : log.slice(Number(offset));
        return HttpResponse.json({
          build: {
            buildId: params.buildId,
            status: 'failed',
            error: 'An internal error occurred.',
            ...(logs ? { logs } : {}),
          },
        });
      }),
    );

    renderEnvironmentSettings();

    const view = await screen.findByRole('region', { name: 'Build log' });
    await waitFor(() => expect(logMessages(view)).toContain('5/14 hello Stopped while cloning'));
    expect(view).not.toHaveTextContent('Failed to clone');
    expect(
      within(logRow(view, 'hello Stopped') as HTMLElement).getByLabelText('The build stopped during this step'),
    ).toBeInTheDocument();
  });

  it("shows E2B phases by icon, with a phase's later lines under its first", async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const log = [
      `[2026-10-08T10:00:01.000Z] [info] [resize-disk] Resizing disk [${'b'.repeat(64)}]`,
      '[2026-10-08T10:00:02.000Z] [info] resize-disk: free 18967 -> 20510 MiB',
      '[2026-10-08T10:00:03.000Z] [info] [finalize] Finalizing template build',
      `[2026-10-08T10:00:04.000Z] [info] [optimize] Optimizing template [${'a'.repeat(64)}]`,
      '[2026-10-08T10:00:05.000Z] [info] Build finished, took 35s',
    ];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : log.slice(Number(offset));
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'ready', ...(logs ? { logs } : {}) } });
      }),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Build bld-1' }));

    const view = await screen.findByRole('region', { name: 'Build log' });
    await waitFor(() =>
      expect(logMessages(view)).toEqual([
        'Resizing disk',
        'resize-disk: free 18967 -> 20510 MiB',
        'Finalizing template build',
        'Optimizing template',
        'Build finished, took 35s',
      ]),
    );
    expect(within(logRow(view, 'Resizing disk') as HTMLElement).getByLabelText('Resize disk')).toBeInTheDocument();
    // The plain detail line sits under its phase, beside the guide line.
    expect(logRow(view, 'resize-disk: free')?.querySelector('.border-l')).not.toBeNull();
    expect(logRow(view, 'Build finished')?.querySelector('.border-l')).toBeNull();
    expect(within(logRow(view, 'Finalizing') as HTMLElement).getByLabelText('Finalize')).toBeInTheDocument();
    expect(within(logRow(view, 'Optimizing') as HTMLElement).getByLabelText('Optimize')).toBeInTheDocument();
  });

  it("ends a failed setup's output with its exit code", async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const log = [
      "[2026-10-08T10:00:00.000Z] [info] [builder 11/14] RUN sh .mastra-sandbox/mastra-repo setup site 'echo reading && cat site.json'",
      '[2026-10-08T10:00:00.100Z] [info] [builder 11/14] [stdout]: reading',
      '[2026-10-08T10:00:00.200Z] [info] [builder 11/14] [stderr]: cat: site.json: No such file or directory',
      '[2026-10-08T10:00:00.300Z] [info] [builder 11/14] [stdout]: ::mastra-repo-result {"repo":"site","step":"setup","status":"failed","path":"/workspace/site","exitCode":1}',
    ];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : log.slice(Number(offset));
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'ready', ...(logs ? { logs } : {}) } });
      }),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Build bld-1' }));

    const view = await screen.findByRole('region', { name: 'Build log' });
    await waitFor(() =>
      expect(logMessages(view)).toEqual([
        '11/14 site Setup echo reading && cat site.json',
        'reading',
        'cat: site.json: No such file or directory',
        'Setup command exited with code 1',
      ]),
    );
    expect(
      within(logRow(view, 'site Setup') as HTMLElement).getByLabelText('Setup failed with exit code 1'),
    ).toBeInTheDocument();
    expect(
      within(logRow(view, 'cat: site.json') as HTMLElement).getByLabelText('Written to stderr'),
    ).toBeInTheDocument();
    expect(within(logRow(view, 'reading') as HTMLElement).queryByLabelText('Written to stderr')).toBeNull();
  });

  it("opens the latest build's log at a repository's failed step when a link asks for it", async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    // The asked-for repository's steps are on the second page; nothing scrolls the reader there.
    const pages: Record<string, string[]> = {
      '0': [
        "[2026-10-08T10:00:00.000Z] [info] [builder 9/14] RUN sh .mastra-sandbox/mastra-repo setup hello 'pnpm i'",
        '[2026-10-08T10:00:00.300Z] [info] [builder 9/14] [stdout]: ::mastra-repo-result {"repo":"hello","step":"setup","status":"ok","path":"/workspace/hello"}',
      ],
      '2': [
        "[2026-10-08T10:00:01.000Z] [info] [builder 11/14] RUN sh .mastra-sandbox/mastra-repo setup site 'cat site.json'",
        '[2026-10-08T10:00:01.200Z] [info] [builder 11/14] [stderr]: cat: site.json: No such file or directory',
        '[2026-10-08T10:00:01.300Z] [info] [builder 11/14] [stdout]: ::mastra-repo-result {"repo":"site","step":"setup","status":"failed","path":"/workspace/site","exitCode":1}',
      ],
    };
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : (pages[offset] ?? []);
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'ready', ...(logs ? { logs } : {}) } });
      }),
    );
    const scrollIntoView = vi.fn();
    // The end of the log never comes into view, so only the link's request reads the next page.
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });

    renderEnvironmentSettings('?repo=site');

    // A ready build normally starts closed; the link opens it.
    expect(await screen.findByRole('button', { name: 'Build bld-1' })).toHaveAttribute('aria-expanded', 'true');
    const view = await screen.findByRole('region', { name: 'Build log' });
    await waitFor(() => expect(logMessages(view)).toContain('11/14 site Setup cat site.json'));
    expect(scrollIntoView).toHaveBeenCalled();
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("scrolls to a repository's failure on a later page, not to its first step", async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const filler = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => `[2026-10-08T10:00:02.000Z] [info] filler ${from + index}`);
    // The repository's clone is on the first page; its failed setup sits mid-way through the second, well above the end.
    const second = [
      ...filler(0, 27),
      "[2026-10-08T10:00:03.000Z] [info] [builder 11/14] RUN sh .mastra-sandbox/mastra-repo setup site 'cat site.json'",
      '[2026-10-08T10:00:03.200Z] [info] [builder 11/14] [stderr]: cat: site.json: No such file or directory',
      '[2026-10-08T10:00:03.300Z] [info] [builder 11/14] [stdout]: ::mastra-repo-result {"repo":"site","step":"setup","status":"failed","path":"/workspace/site","exitCode":1}',
      ...filler(27, 170),
    ];
    const pages: Record<string, string[]> = {
      '0': [
        "[2026-10-08T10:00:00.000Z] [info] [builder 6/14] RUN sh .mastra-sandbox/mastra-repo clone site 'https://github.com/acme/site.git'",
        '[2026-10-08T10:00:01.000Z] [info] [builder 6/14] [stdout]: ::mastra-repo-result {"repo":"site","step":"clone","status":"ok","path":"/workspace/site"}',
      ],
      '2': second,
    };
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : (pages[offset] ?? []);
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'ready', ...(logs ? { logs } : {}) } });
      }),
    );
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const scrolls: number[] = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
    // jsdom has no layout, so give the list the height of its rows or every scroll clamps to the top.
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 200 * 24 });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value(options: ScrollToOptions) {
        if (typeof options?.top === 'number') scrolls.push(options.top);
      },
    });

    renderEnvironmentSettings('?repo=site');

    const view = await screen.findByRole('region', { name: 'Build log' });
    // Finding the clone on the first page isn't enough: the second page, with the failure, has to be read too.
    await waitFor(() => expect(logMessages(view).join('\n')).toContain('filler 0'));
    // ...and the list moves off its top to reach it, where the clone already was.
    await waitFor(() => expect(scrolls.some(top => top > 0)).toBe(true));
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
  });

  it('streams a running build log by reading from where the last read ended', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const offsets: number[] = [];
    const arriving = [['Step 1/3'], ['Step 2/3', 'Step 3/3']];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        if (offset === null) return HttpResponse.json({ build: { buildId: params.buildId, status: 'building' } });
        offsets.push(Number(offset));
        const page = arriving.shift() ?? [];
        const status = arriving.length > 0 || page.length > 0 ? 'building' : 'ready';
        return HttpResponse.json({ build: { buildId: params.buildId, status, logs: page } });
      }),
    );

    renderEnvironmentSettings();

    const row = await screen.findByRole('button', { name: 'Build bld-1' });
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('Step 1/3')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Build log')).toHaveTextContent('Step 3/3'), { timeout: 5_000 });
    await waitFor(() => expect(offsets).toEqual([0, 1, 3]), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 2_500));
    expect(offsets).toEqual([0, 1, 3]);
  }, 15_000);

  it('keeps a running build open when it finishes, so the log stays where the reader is', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    let logReads = 0;
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const status = logReads >= 2 ? 'ready' : 'building';
        if (offset === null) return HttpResponse.json({ build: { buildId: params.buildId, status } });
        logReads += 1;
        return HttpResponse.json({
          build: { buildId: params.buildId, status, logs: logReads === 1 ? ['Step 1/1'] : [] },
        });
      }),
    );

    renderEnvironmentSettings();

    const row = await screen.findByRole('button', { name: 'Build bld-1' });
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText('Step 1/1')).toBeInTheDocument();
    await waitFor(() => expect(within(row).getByText('Ready')).toBeInTheDocument(), { timeout: 15_000 });
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Build log')).toHaveTextContent('Step 1/1');
  }, 25_000);

  it('loads a finished build log a page at a time until a read returns no lines', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    // The end of the log is always in view, so each page read leads to the next until it's caught up.
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly notify: (entries: Array<{ isIntersecting: boolean }>) => void) {}
        observe() {
          this.notify([{ isIntersecting: true }]);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const pages: Record<string, string[]> = { '0': ['line 1', 'line 2'], '2': ['line 3'] };
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : (pages[offset] ?? []);
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'ready', ...(logs ? { logs } : {}) } });
      }),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();

    const row = await screen.findByRole('button', { name: 'Build bld-1' });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    await user.click(row);
    expect(await screen.findByText(/line 2/)).toBeInTheDocument();

    await waitFor(() => expect(screen.getByLabelText('Build log')).toHaveTextContent('line 3'));
    expect(logMessages(screen.getByRole('region', { name: 'Build log' }))).toEqual(['line 1', 'line 2', 'line 3']);
  });

  it('offers Retry when the first read of a finished build log fails, and shows the log once it loads', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    let failed = false;
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        if (offset === '0' && !failed) {
          failed = true;
          return HttpResponse.json({ error: 'upstream_unavailable' }, { status: 502 });
        }
        const logs = offset === '0' ? ['line 1'] : offset === null ? undefined : [];
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'ready', ...(logs ? { logs } : {}) } });
      }),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Build bld-1' }));
    await user.click(await screen.findByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(screen.getByLabelText('Build log')).toHaveTextContent('line 1'));
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('says how long ago the latest build started', async () => {
    const attemptedAt = new Date(Date.now() - 20 * 60_000).toISOString();
    const holder = { environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt } }) };
    useFactory();
    useEnvironment(holder);
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params }) =>
        HttpResponse.json({ build: { buildId: params.buildId, status: 'ready' } }),
      ),
    );

    renderEnvironmentSettings();

    expect(
      await within(await screen.findByRole('list', { name: 'Latest build' })).findByText('20 minutes ago'),
    ).toBeInTheDocument();
  });

  it('shows each repository step on one row that ends in how it went', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const result = (fields: string) => `[stdout]: ::mastra-repo-result {${fields}}`;
    const log = [
      "[2026-10-08T10:00:00.500Z] [info] [builder 4/9] RUN sh .mastra-sandbox/mastra-repo clone hello 'https://github.com/octocat/hello'",
      `[2026-10-08T10:00:01.000Z] [info] [builder 4/9] ${result('"repo":"hello","step":"clone","status":"ok","path":"/home/user/hello","url":"https://github.com/octocat/hello"')}`,
      "[2026-10-08T10:00:01.100Z] [info] [builder 5/9] RUN sh .mastra-sandbox/mastra-repo setup hello 'pnpm i && pnpm build'",
      '[2026-10-08T10:00:01.500Z] [info] [builder 5/9] [stdout]: built',
      `[2026-10-08T10:00:01.600Z] [info] [builder 5/9] ${result('"repo":"hello","step":"setup","status":"ok"')}`,
      "[2026-10-08T10:00:01.700Z] [info] [builder 6/9] RUN sh .mastra-sandbox/mastra-repo clone docs 'https://github.com/octocat/docs'",
      `[2026-10-08T10:00:02.000Z] [info] [builder 6/9] ${result('"repo":"docs","step":"clone","status":"failed","path":"/home/user/docs","error":"fatal: repository not found"')}`,
      '[2026-10-08T10:00:02.100Z] [info] CACHED [builder 7/9] RUN pnpm -r build',
      '[2026-10-08T10:00:02.200Z] [info] [builder 8/9] RUN pnpm test',
    ];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : log.slice(Number(offset));
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'ready', ...(logs ? { logs } : {}) } });
      }),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Build bld-1' }));
    const view = await screen.findByRole('region', { name: 'Build log' });
    // Successful results only show on their step; a failure's error shows under it.
    await waitFor(() => expect(view.querySelectorAll('[data-index]')).toHaveLength(7));
    expect(logMessages(view)).toEqual([
      '4/9 hello Cloned into /home/user/hello',
      '5/9 hello Setup pnpm i && pnpm build',
      'built',
      '6/9 docs Failed to clone into /home/user/docs',
      'fatal: repository not found',
      '7/9 Setup pnpm -r build',
      '8/9 Setup pnpm test',
    ]);
    // A cached workspace setup step shows the cached mark; one that ran shows that it succeeded.
    const cachedSetup = within(logRow(view, 'Setup pnpm -r') as HTMLElement);
    expect(cachedSetup.getByLabelText('Cached')).toBeInTheDocument();
    expect(cachedSetup.queryByLabelText('Setup succeeded')).not.toBeInTheDocument();
    expect(
      within(logRow(view, 'Setup pnpm test') as HTMLElement).getByLabelText('Setup succeeded'),
    ).toBeInTheDocument();
    expect(view).not.toHaveTextContent('CACHED');
    expect(within(logRow(view, 'hello Cloned') as HTMLElement).getByLabelText('Cloned')).toBeInTheDocument();
    expect(
      within(logRow(view, 'docs Failed to clone') as HTMLElement).getByLabelText('Failed to clone'),
    ).toBeInTheDocument();
    expect(view).not.toHaveTextContent('::mastra-repo-result');
    expect(view).not.toHaveTextContent('.mastra-sandbox/mastra-repo');
  });

  it('spins on the step the build is running until its result arrives', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const log = [
      "[2026-10-08T10:00:00.500Z] [info] [builder 4/9] RUN sh .mastra-sandbox/mastra-repo clone hello 'https://github.com/octocat/hello'",
    ];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : log.slice(Number(offset));
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'building', ...(logs ? { logs } : {}) } });
      }),
    );

    renderEnvironmentSettings();

    const view = await screen.findByRole('region', { name: 'Build log' });
    await waitFor(() => expect(logMessages(view)[0]).toMatch(/^4\/9 hello Cloning [\d.]+ s$/));
    expect(within(logRow(view, 'Cloning') as HTMLElement).getByLabelText('Cloning')).toBeInTheDocument();
  });

  /** Serves a finished three-line build log, one line per level, from any offset. */
  function serveLevelLog() {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const log = [
      '[2026-10-08T10:00:00.000Z] [info] [builder 1/2] RUN pnpm install',
      '[2026-10-08T10:00:04.300Z] [debug] Uploading layer: c4d0e9eb',
      '[2026-10-08T10:00:05.000Z] [warn] [builder 1/2] [stderr]: deprecated package',
    ];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : log.slice(Number(offset));
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'ready', ...(logs ? { logs } : {}) } });
      }),
    );
  }

  /** Opens the build's log with the levels the reader saved on an earlier visit. */
  async function openLogShowing(levels: string[] | undefined) {
    if (levels) localStorage.setItem('mastra:environment-build-log:levels', JSON.stringify(levels));
    renderEnvironmentSettings();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(await screen.findByRole('button', { name: 'Build bld-1' }));
    const view = await screen.findByRole('region', { name: 'Build log' });
    return { user, view };
  }

  it('hides DEBUG by default, shows it when turned on, and copies the whole log', async () => {
    serveLevelLog();
    const { user, view } = await openLogShowing(undefined);
    await waitFor(() => expect(logMessages(view)).toEqual(['1/2 RUN pnpm install', 'deprecated package']));
    expect(levelToggle('Debug')).toHaveAttribute('aria-pressed', 'false');

    await user.click(levelToggle('Debug'));
    await waitFor(() =>
      expect(logMessages(view)).toEqual(['1/2 RUN pnpm install', 'Uploading layer: c4d0e9eb', 'deprecated package']),
    );
    // Times count from the log's first line.
    expect(logRow(view, 'Uploading layer')).toHaveTextContent('4.3s');

    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(screen.getByRole('button', { name: 'Copy logs' }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('RUN pnpm install'));
    expect(writeText.mock.calls[0]?.[0].split('\n')).toHaveLength(3);
  });

  it('hides a level when its toggle is turned off, and brings it back when turned on', async () => {
    serveLevelLog();
    const { user, view } = await openLogShowing(['warn']);
    await waitFor(() => expect(logMessages(view)).toEqual(['deprecated package']));

    await user.click(levelToggle('Info'));
    await waitFor(() => expect(logMessages(view)).toEqual(['1/2 RUN pnpm install', 'deprecated package']));
    await user.click(levelToggle('Warn'));
    await waitFor(() => expect(logMessages(view)).toEqual(['1/2 RUN pnpm install']));
  });

  it('remembers the levels shown the next time a build log opens', async () => {
    serveLevelLog();
    const { user } = await openLogShowing(undefined);
    await user.click(levelToggle('Debug'));
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('mastra:environment-build-log:levels') ?? '[]')).toContain('debug'),
    );
    cleanup();

    const { view } = await openLogShowing(undefined);
    await waitFor(() => expect(view).toHaveTextContent('Uploading layer'));
  });

  it('says a build is already running when Build now lands while one starts', async () => {
    const holder = { environment: environmentPayload() };
    useFactory();
    useEnvironment(holder);
    server.use(
      http.post(`${ENVIRONMENT_URL}/build`, () => HttpResponse.json({ outcome: 'skipped', reason: 'starting' })),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Build now' }));
    expect(await screen.findByText('A build is already running')).toBeInTheDocument();
    expect(screen.queryByText(/Build not started/)).toBeNull();
  });

  it('refreshes the build history after Build now so the new build is listed', async () => {
    const holder = { environment: e2bEnvironment() };
    useFactory();
    useEnvironment(holder);
    const builds = buildHistory();
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds`, () => HttpResponse.json({ builds })),
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params }) =>
        HttpResponse.json({ build: { buildId: params.buildId, status: 'building', templateId: 'tpl-1' } }),
      ),
      http.post(`${ENVIRONMENT_URL}/build`, () => {
        builds.unshift({ buildId: 'tpl-1:bld-3', status: 'building', templateId: 'tpl-1' });
        return HttpResponse.json({ outcome: 'started', buildId: 'tpl-1:bld-3', templateId: 'tpl-1' });
      }),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();

    await screen.findByRole('button', { name: 'Build tpl-1:bld-2' });
    expect(screen.queryByRole('button', { name: 'Build tpl-1:bld-3' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Build now' }));
    expect(await screen.findByRole('button', { name: 'Build tpl-1:bld-3' })).toBeInTheDocument();
  });

  it('saves a setting without starting a build', async () => {
    const holder = { environment: environmentPayload() };
    useFactory();
    useEnvironment(holder);
    const patches = recordPatches(holder);

    renderEnvironmentSettings();
    const user = userEvent.setup();

    const memory = await screen.findByRole('spinbutton', { name: 'Memory (MB)' });
    await user.type(memory, '4096{Enter}');
    expect(await screen.findByText('Environment saved')).toBeInTheDocument();
    expect(patches).toEqual([{ settings: { memoryMb: 4096 } }]);
    expect(screen.queryByText('Build queued')).not.toBeInTheDocument();
  });

  it('shows the build a save started once the server starts it', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-old', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    server.use(
      http.patch(ENVIRONMENT_URL, () => {
        // The server answers with the environment as saved, and starts the build a moment later in the background.
        const saved = holder.environment;
        setTimeout(() => {
          holder.environment = {
            ...holder.environment,
            build: { buildId: 'bld-new', attemptedAt: '2026-10-08T11:00:00Z' },
          };
        }, 1_000);
        return HttpResponse.json({ environment: saved });
      }),
      http.get(`${ENVIRONMENT_URL}/builds`, () => HttpResponse.json({ error: 'no_history' }, { status: 404 })),
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params }) =>
        HttpResponse.json({
          build: { buildId: params.buildId, status: params.buildId === 'bld-new' ? 'building' : 'ready' },
        }),
      ),
    );

    renderEnvironmentSettings();
    const user = userEvent.setup();

    expect(await screen.findAllByText('Ready')).not.toHaveLength(0);
    await user.type(await screen.findByRole('spinbutton', { name: 'Memory (MB)' }), '4096{Enter}');
    expect(await screen.findByText('Environment saved')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('list', { name: 'Latest build' })).toHaveTextContent('Building'), {
      timeout: 6_000,
    });
  }, 15_000);
});
