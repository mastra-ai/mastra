// What the install tests share: the install they run against, a label that
// names the run, and the sweep that removes what the run made.
//
// The install is the one `SAHARA_API` and `SAHARA_API_TOKEN` name. With
// neither, the tests are skipped, unless `SAHARA_REQUIRE_INSTALL` is `1`, as
// a run against an install sets it: there a test with no install fails. The install's
// web domain, from its settings (`[web] domain`), is `SAHARA_WEB_DOMAIN`, or
// empty for an install that has none.
import { randomBytes } from 'node:crypto';

import { ApiError, Client } from '@sahara-sh/client';

import { SaharaSandbox } from '../src/index';
import type { SaharaSandboxOptions } from '../src/index';

/** The label that every sandbox and snapshot of a run carries. */
export const RUN_LABEL = 'mastra-test-run';

const api = process.env['SAHARA_API'];
const token = process.env['SAHARA_API_TOKEN'];

if ((api === undefined || token === undefined) && process.env['SAHARA_REQUIRE_INSTALL'] === '1') {
  throw new Error('SAHARA_REQUIRE_INSTALL is 1, but SAHARA_API and SAHARA_API_TOKEN do not both name an install');
}

/** Whether the install tests are skipped: no install is named by SAHARA_API and SAHARA_API_TOKEN. */
export const skip: boolean = api === undefined || token === undefined;

/** The run's name: `SAHARA_TEST_RUN`, or one made for this file. */
export const run = process.env['SAHARA_TEST_RUN'] ?? `r${randomBytes(6).toString('hex')}`;

/**
 * Sweep what this file made, after its tests, when the run is its own. A run
 * named by `SAHARA_TEST_RUN` is shared by every file, which run at once, and
 * the global setup sweeps it once they have all ended (`global-setup.ts`).
 */
export async function sweepOwnRun(): Promise<void> {
  if (skip === false && process.env['SAHARA_TEST_RUN'] === undefined) {
    await sweep();
  }
}

/** The install's domain for web addresses, or undefined for one that has none. */
export const webDomain = process.env['SAHARA_WEB_DOMAIN'] === '' ? undefined : process.env['SAHARA_WEB_DOMAIN'];

/**
 * How long one test may take.
 * Placeholder, ends: a resume under load took up to 28 s (a bench on
 * 2026-12-07), and a test makes, pauses and resumes more than once; nobody has
 * measured a whole test on a loaded install.
 */
export const TEST_MS = Number(process.env['SAHARA_TEST_TIMEOUT_MS'] ?? 600_000);

let shared: Client | undefined;

/** A client of the install, for what a test reads past the adapter. */
export function client(): Client {
  shared ??= new Client(api, token);
  return shared;
}

/** A sandbox on the install, with the run's label, and a logical id of the run's own. */
export function sandbox(name: string, options: SaharaSandboxOptions = {}): SaharaSandbox {
  return new SaharaSandbox({
    id: `${run}-${name}`,
    ...(api !== undefined && { apiUrl: api }),
    ...(token !== undefined && { apiToken: token }),
    ...options,
    labels: { ...options.labels, [RUN_LABEL]: run },
  });
}

/** Close every sandbox and delete every snapshot that carries the run's label. */
export async function sweep(): Promise<{ sandboxes: number; snapshots: number }> {
  const install = client();
  const labels = { [RUN_LABEL]: run };
  let sandboxes = 0;
  let snapshots = 0;
  // Each resource is tried whatever happened to the others; the failures are
  // reported together at the end. One that is gone already is not a failure.
  const failures: unknown[] = [];
  const attempt = async (what: () => Promise<unknown>): Promise<boolean> => {
    try {
      await what();
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.kind === 'not_found') {
        return true;
      }
      failures.push(error);
      return false;
    }
  };
  for await (const found of install.sandboxes({ labels })) {
    if (found.phase !== 'closed' && found.phase !== 'closing' && (await attempt(() => install.close(found.id)))) {
      sandboxes += 1;
    }
  }
  for await (const found of install.snapshots({ labels })) {
    if (await attempt(() => install.deleteSnapshot(found.id))) {
      snapshots += 1;
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `the sweep of run ${run} left ${failures.length} resources behind`);
  }
  return { sandboxes, snapshots };
}

/** Read the sandbox's phase until it is `phase`, for at most `withinMs`. */
export async function untilPhase(sandboxId: string, phase: string, withinMs = 120_000): Promise<void> {
  const deadline = Date.now() + withinMs;
  for (;;) {
    const found = await client().sandbox(sandboxId);
    if (found.phase === phase) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`${sandboxId} was not ${phase} within ${withinMs} ms: it is ${found.phase}`);
    }
    if (found.phase === 'closed') {
      throw new Error(`${sandboxId} closed while it was awaited ${phase}: ${found.diagnosis?.summary ?? 'no summary'}`);
    }
    // Placeholder, paces: how often the phase is read.
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

/** Run `line` in the sandbox, and fail unless it exits 0; its standard output, trimmed. */
export async function sh(on: SaharaSandbox, line: string): Promise<string> {
  const result = await on.executeCommand!('sh', ['-c', line]);
  if (result.exitCode !== 0) {
    throw new Error(`\`${line}\` exited ${result.exitCode}: ${result.stderr}`);
  }
  return result.stdout.trim();
}
