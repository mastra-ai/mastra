import type { EnvironmentBuild } from '@mastra/playground-ui/components/EnvironmentBuild';
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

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

function renderEnvironmentSettings() {
  return renderWithProviders(
    <MemoryRouter initialEntries={[`/factories/${FACTORY_ID}/settings/factory`]}>
      <Routes>
        <Route path="/factories/:factoryId/settings/factory" element={<FactoryManagementSection />} />
      </Routes>
      <Toaster position="bottom-right" />
    </MemoryRouter>,
  );
}

/** Picks a minimum level from the log's level menu and waits for the filter to report it. */
async function pickLevel(user: ReturnType<typeof userEvent.setup>, from: string, to: string) {
  await user.click(screen.getByRole('button', { name: `Min level: ${from}` }));
  await user.click(await screen.findByRole('menuitemradio', { name: to }));
  await screen.findByRole('button', { name: `Min level: ${to}` });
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
    expect(failed).toHaveAttribute('aria-expanded', 'true');
    expect(ready).toHaveAttribute('aria-expanded', 'false');
    expect(await screen.findByText('Step 3 failed: failed to run command: exit status 1')).toBeInTheDocument();
    const log = screen.getByRole('log', { name: 'Build log' });
    expect(log).toHaveTextContent('ERR_PNPM_FETCH 404');
    expect(log).not.toHaveTextContent('[stderr]');
    expect(log.querySelector('[data-step="3"]')).toHaveTextContent('Step 3/7RUN pnpm install');
    expect(logReads).not.toContain('tpl-1:bld-1@0');

    await user.click(ready);
    expect(await screen.findByText('done')).toBeInTheDocument();
    expect(logReads).toContain('tpl-1:bld-1@0');

    await user.click(failed);
    expect(failed).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/ERR_PNPM_FETCH/)).toBeNull();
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
    const rows = screen.getByRole('log', { name: 'Build log' }).querySelectorAll('[data-line]');
    expect([...rows].map(row => row.textContent)).toEqual(['line 1', 'line 2', 'line 3']);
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
    const view = await screen.findByRole('log', { name: 'Build log' });
    await waitFor(() =>
      expect(view.querySelector('[data-line="1"]')).toHaveTextContent('Cloned octocat/hello into /home/user/hello'),
    );
    expect(view.querySelector('[data-line="3"]')).toHaveTextContent('Set up hello: pnpm i && pnpm build');
    expect(view.querySelector('[data-line="4"]')).toHaveTextContent('built');
    expect(view.querySelector('[data-line="6"]')).toHaveTextContent(
      'Failed to clone octocat/docs into /home/user/docs',
    );
    // A failure's error shows under its step; successful results only show on their step.
    expect(view.querySelector('[data-line="7"]')).toHaveTextContent('fatal: repository not found');
    expect(view.querySelector('[data-line="2"]')).toBeNull();
    expect(view.querySelector('[data-line="5"]')).toBeNull();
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

    const view = await screen.findByRole('log', { name: 'Build log' });
    await waitFor(() => expect(view).toHaveTextContent('Cloning octocat/hello'));
    expect(within(view).getByRole('status')).toBeInTheDocument();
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

  /** Opens the build's log with the reader's saved minimum level, as a later visit would. */
  async function openLogAt(level: string | undefined) {
    if (level) localStorage.setItem('mastra:environment-build-log:min-level', JSON.stringify(level));
    renderEnvironmentSettings();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(await screen.findByRole('button', { name: 'Build bld-1' }));
    const view = await screen.findByRole('log', { name: 'Build log' });
    const order = () => [...view.querySelectorAll('[data-line]')].map(row => row.getAttribute('data-line'));
    return { user, view, order };
  }

  it('starts at INFO, then shows every level, sorts and copies at DEBUG', async () => {
    serveLevelLog();
    const { user, view, order } = await openLogAt(undefined);
    await waitFor(() => expect(view).toHaveTextContent('RUN pnpm install'));
    expect(view).not.toHaveTextContent('Uploading layer');

    await pickLevel(user, 'INFO', 'DEBUG');
    await waitFor(() => expect(order()).toEqual(['1', '2', '3']));
    expect(view.querySelector('[data-line="2"] [data-elapsed]')).toHaveAttribute('data-elapsed', '4.3s');
    await user.click(screen.getByRole('button', { name: 'Time, oldest first' }));
    expect(order()).toEqual(['3', '2', '1']);
    expect(screen.getByRole('button', { name: 'Time, newest first' })).toBeInTheDocument();

    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(screen.getByRole('button', { name: 'Build log actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Copy log' }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('RUN pnpm install'));
    expect(writeText.mock.calls[0]?.[0].split('\n')).toHaveLength(3);
  });

  it('hides lines below WARN, and lowering the level brings them back', async () => {
    serveLevelLog();
    const { user, view, order } = await openLogAt('warn');
    await waitFor(() => expect(view).toHaveTextContent('deprecated package'));
    expect(view).not.toHaveTextContent('RUN pnpm install');
    expect(view).not.toHaveTextContent('Uploading layer');

    await pickLevel(user, 'WARN', 'DEBUG');
    await waitFor(() => expect(order()).toEqual(['1', '2', '3']));
  });

  it('keeps the header at ERROR when no line is left, so the level can still be lowered', async () => {
    serveLevelLog();
    const { user, order } = await openLogAt('error');
    expect(await screen.findByText('No lines at this level.')).toBeInTheDocument();

    await pickLevel(user, 'ERROR', 'DEBUG');
    await waitFor(() => expect(order()).toEqual(['1', '2', '3']));
  });

  it('remembers the chosen minimum level the next time a build log opens', async () => {
    const holder = {
      environment: environmentPayload({ build: { buildId: 'bld-1', attemptedAt: '2026-10-08T10:00:00Z' } }),
    };
    useFactory();
    useEnvironment(holder);
    const log = [
      '[2026-10-08T10:00:00.000Z] [info] [builder 1/2] RUN pnpm install',
      '[2026-10-08T10:00:04.300Z] [debug] Uploading layer: c4d0e9eb',
    ];
    server.use(
      http.get(`${ENVIRONMENT_URL}/builds/:buildId`, ({ params, request }) => {
        const offset = new URL(request.url).searchParams.get('logsOffset');
        const logs = offset === null ? undefined : log.slice(Number(offset));
        return HttpResponse.json({ build: { buildId: params.buildId, status: 'ready', ...(logs ? { logs } : {}) } });
      }),
    );
    const user = userEvent.setup({ pointerEventsCheck: 0 });

    const first = renderEnvironmentSettings();
    await user.click(await screen.findByRole('button', { name: 'Build bld-1' }));
    await pickLevel(user, 'INFO', 'DEBUG');
    await waitFor(() => expect(screen.getByRole('log', { name: 'Build log' })).toHaveTextContent('Uploading layer'));
    first.unmount();

    renderEnvironmentSettings();
    await user.click(await screen.findByRole('button', { name: 'Build bld-1' }));
    const view = await screen.findByRole('log', { name: 'Build log' });
    await waitFor(() => expect(view).toHaveTextContent('Uploading layer'));
    expect(screen.getByRole('button', { name: 'Min level: DEBUG' })).toBeInTheDocument();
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
