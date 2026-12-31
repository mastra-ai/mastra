import { RequestContext } from '@mastra/core/request-context';
import { afterEach, describe, expect, it } from 'vitest';

import {
  __clearSessionEnvironmentsForTests,
  clearSessionEnvironment,
  clearSessionSandboxNote,
  FactoryEnvironmentStateProcessor,
  peekSessionEnvironmentTeardown,
  recordSessionEnvironment,
  setSessionEnvironmentBuildNote,
  setSessionEnvironmentNote,
  setSessionSandboxNote,
  updateSessionEnvironmentRepository,
} from './environment-state-processor.js';
import type { SessionEnvironmentState } from './environment-state-processor.js';

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

function requestContext(sessionId = 'sess-1', state: Record<string, unknown> = { factoryProjectId: PROJECT_ID }) {
  const context = new RequestContext();
  context.set('controller', {
    sessionId,
    resourceId: PROJECT_ID,
    threadId: 'thread-1',
    getState: () => state,
  });
  return context;
}

function stateArgs(context: RequestContext, overrides: Record<string, unknown> = {}) {
  return {
    requestContext: context,
    threadId: 'thread-1',
    resourceId: 'sess-1',
    activeStateSignals: [],
    contextWindow: { hasSnapshot: false },
    deltasSinceSnapshot: [],
    ...overrides,
  } as never;
}

const environment: SessionEnvironmentState = {
  workingDirectory: '/home/user',
  repositories: [
    {
      slug: 'acme/template-docs-expert',
      dir: '/home/user/template-docs-expert',
      branch: 'factory/issue-7',
      defaultBranch: 'main',
      setupStatus: 'ok',
    },
    {
      slug: 'acme/mastra',
      dir: '/home/user/mastra',
      branch: null,
      defaultBranch: 'main',
      setupStatus: 'skipped',
    },
  ],
};

afterEach(() => {
  __clearSessionEnvironmentsForTests();
});

describe('FactoryEnvironmentStateProcessor', () => {
  it('emits nothing before the session booted an environment', async () => {
    const processor = new FactoryEnvironmentStateProcessor();
    await expect(processor.computeStateSignal(stateArgs(requestContext()))).resolves.toBeUndefined();
  });

  it('emits for a user session whose controller state has no factoryProjectId', async () => {
    recordSessionEnvironment('sess-1', environment);
    const processor = new FactoryEnvironmentStateProcessor();

    const signal = await processor.computeStateSignal(stateArgs(requestContext('sess-1', {})));

    expect(signal).toMatchObject({ id: 'factory-environment', attributes: { repositories: 2 } });
    await expect(processor.computeStateSignal(stateArgs(requestContext('other', {})))).resolves.toBeUndefined();
  });

  it('describes every booted repository with its directory, branch and setup status', async () => {
    recordSessionEnvironment('sess-1', environment);
    const processor = new FactoryEnvironmentStateProcessor();

    const signal = await processor.computeStateSignal(stateArgs(requestContext()));

    expect(signal).toMatchObject({
      id: 'factory-environment',
      mode: 'snapshot',
      tagName: 'factory-environment',
      value: { environment },
      attributes: { workingDirectory: '/home/user', repositories: 2 },
    });
    const contents = (signal as { contents: string }).contents;
    expect(contents).toContain('2 repositories under /home/user, your working directory');
    expect(contents).toContain(
      '1. acme/template-docs-expert at /home/user/template-docs-expert on factory/issue-7 (default main, setup ok)',
    );
    expect(contents).toContain('2. acme/mastra at /home/user/mastra on (detached) (default main, setup skipped)');
    expect(contents).toContain("A directory's AGENTS.md loads after you open a file there with view or an edit tool");
    expect(contents).toContain(
      'Before your first change in a directory, read any AGENTS.md in it or its parent directories you have not seen yet.',
    );
  });

  it('says the commit setup ran at, and warns when the checkout is at another one', async () => {
    recordSessionEnvironment('sess-1', {
      ...environment,
      repositories: [
        { ...environment.repositories[0]!, builtCommit: 'a'.repeat(40), checkoutCommit: 'c'.repeat(40) },
        { ...environment.repositories[1]!, setupStatus: 'ok', builtCommit: 'b'.repeat(40) },
      ],
    });
    const processor = new FactoryEnvironmentStateProcessor();

    const contents = ((await processor.computeStateSignal(stateArgs(requestContext()))) as { contents: string })
      .contents;

    expect(contents).toContain(
      '1. acme/template-docs-expert at /home/user/template-docs-expert on factory/issue-7 (default main, setup ok), setup ran at aaaaaaaaaaaa; the checkout is at cccccccccccc, so build output and installed dependencies may be out of date',
    );
    expect(contents).toContain(
      '2. acme/mastra at /home/user/mastra on (detached) (default main, setup ok), setup ran at bbbbbbbbbbbb\n',
    );
  });

  it("tells the agent why the build couldn't provide a repository, under that repository", async () => {
    const buildError =
      "The environment build couldn't clone this repository, so its setup command didn't run: no access";
    recordSessionEnvironment('sess-1', {
      ...environment,
      repositories: [
        environment.repositories[0]!,
        { ...environment.repositories[1]!, setupStatus: 'failed', buildError },
      ],
    });

    const signal = await new FactoryEnvironmentStateProcessor().computeStateSignal(stateArgs(requestContext()));

    expect((signal as { contents: string }).contents).toContain(
      `2. acme/mastra at /home/user/mastra on (detached) (default main, setup failed)\n   ${buildError}\n`,
    );
  });

  it('names a one-repository environment by its checkout as the working directory, with no multi-repository advice', async () => {
    recordSessionEnvironment('sess-1', {
      workingDirectory: '/home/user',
      repositories: [environment.repositories[0]!],
    });
    const processor = new FactoryEnvironmentStateProcessor();

    const signal = await processor.computeStateSignal(stateArgs(requestContext()));

    expect(signal).toMatchObject({
      attributes: { workingDirectory: '/home/user/template-docs-expert', repositories: 1 },
    });
    const contents = (signal as { contents: string }).contents;
    expect(contents).toContain(
      'Factory environment: 1 repository, acme/template-docs-expert at /home/user/template-docs-expert, your working directory.',
    );
    expect(contents).toContain('1. acme/template-docs-expert at /home/user/template-docs-expert on factory/issue-7');
    expect(contents).not.toContain('repositories under');
    expect(contents).not.toContain('Run git and project commands inside the repository directory');
    expect(contents).toContain("A directory's AGENTS.md loads after you open a file there with view or an edit tool");
    expect(contents).toContain(
      'Before your first change in a directory, read any AGENTS.md in it or its parent directories you have not seen yet.',
    );
  });

  it('does not point an untrusted checkout at its working-tree AGENTS.md files', async () => {
    recordSessionEnvironment('sess-1', environment);
    const processor = new FactoryEnvironmentStateProcessor();

    const signal = await processor.computeStateSignal(
      stateArgs(requestContext('sess-1', { factoryProjectId: PROJECT_ID, untrustedCheckout: true })),
    );

    const contents = (signal as { contents: string }).contents;
    expect(contents).toContain('2 repositories under /home/user');
    expect(contents).not.toContain('AGENTS.md');
  });

  it('re-emits without the AGENTS.md guidance when a trusted session turns untrusted', async () => {
    recordSessionEnvironment('sess-1', environment);
    const processor = new FactoryEnvironmentStateProcessor();
    const trusted = (await processor.computeStateSignal(stateArgs(requestContext()))) as {
      cacheKey: string;
      contents: string;
    };
    expect(trusted.contents).toContain('AGENTS.md');
    const inWindow = {
      contextWindow: { hasSnapshot: true },
      lastSnapshot: { metadata: { state: { cacheKey: trusted.cacheKey } } },
      tracking: { currentCacheKey: trusted.cacheKey },
    };

    const untrusted = (await processor.computeStateSignal(
      stateArgs(requestContext('sess-1', { factoryProjectId: PROJECT_ID, untrustedCheckout: true }), inWindow),
    )) as { cacheKey: string; contents: string; mode: string };
    expect(untrusted.mode).toBe('snapshot');
    expect(untrusted.cacheKey).not.toBe(trusted.cacheKey);
    expect(untrusted.contents).not.toContain('AGENTS.md');
  });

  it('is quiet while the snapshot in the window matches, and emits again when the set changes', async () => {
    recordSessionEnvironment('sess-1', environment);
    const processor = new FactoryEnvironmentStateProcessor();
    const first = (await processor.computeStateSignal(stateArgs(requestContext()))) as { cacheKey: string };
    const inWindow = {
      contextWindow: { hasSnapshot: true },
      lastSnapshot: { metadata: { state: { cacheKey: first.cacheKey } } },
      tracking: { currentCacheKey: first.cacheKey },
    };

    await expect(processor.computeStateSignal(stateArgs(requestContext(), inWindow))).resolves.toBeUndefined();

    recordSessionEnvironment('sess-1', { ...environment, repositories: environment.repositories.slice(0, 1) });
    const second = (await processor.computeStateSignal(stateArgs(requestContext(), inWindow))) as {
      cacheKey: string;
      mode: string;
    };
    expect(second.mode).toBe('snapshot');
    expect(second.cacheKey).not.toBe(first.cacheKey);
  });

  it('re-emits with the pushed branch and change request after a source-control tool updates a repository', async () => {
    recordSessionEnvironment('sess-1', environment);
    const processor = new FactoryEnvironmentStateProcessor();
    const first = (await processor.computeStateSignal(stateArgs(requestContext()))) as { cacheKey: string };
    const inWindow = {
      contextWindow: { hasSnapshot: true },
      lastSnapshot: { metadata: { state: { cacheKey: first.cacheKey } } },
      tracking: { currentCacheKey: first.cacheKey },
    };

    updateSessionEnvironmentRepository('sess-1', 'ACME/mastra', { branch: 'factory/issue-7' });
    updateSessionEnvironmentRepository('sess-1', 'acme/mastra', {
      changeRequestUrl: 'https://github.com/acme/mastra/pull/9',
    });
    updateSessionEnvironmentRepository('sess-1', 'acme/elsewhere', { branch: 'ignored' });
    updateSessionEnvironmentRepository('other', 'acme/mastra', { branch: 'ignored' });

    const second = (await processor.computeStateSignal(stateArgs(requestContext(), inWindow))) as {
      cacheKey: string;
      contents: string;
    };
    expect(second.cacheKey).not.toBe(first.cacheKey);
    expect(second.contents).toContain(
      '2. acme/mastra at /home/user/mastra on factory/issue-7 (default main, setup skipped), change request https://github.com/acme/mastra/pull/9',
    );
    expect(second.contents).not.toContain('elsewhere');
    expect(second.contents).not.toContain('ignored');
    // The first repository is untouched and the recorded state object was not mutated in place.
    expect(second.contents).toContain(
      '1. acme/template-docs-expert at /home/user/template-docs-expert on factory/issue-7 (default main, setup ok)\n',
    );
    expect(environment.repositories[1]!.branch).toBeNull();
  });

  it('renders the boot note as the last line, drops it when cleared, and changes the cache key both ways', async () => {
    recordSessionEnvironment('sess-1', environment);
    const processor = new FactoryEnvironmentStateProcessor();
    const first = (await processor.computeStateSignal(stateArgs(requestContext()))) as { cacheKey: string };

    setSessionEnvironmentNote(
      'sess-1',
      'GH_TOKEN covers acme/template-docs-expert only; use the source_control_* tools.',
    );
    setSessionEnvironmentNote('other', 'ignored');
    const noted = (await processor.computeStateSignal(stateArgs(requestContext()))) as {
      cacheKey: string;
      contents: string;
    };
    expect(noted.cacheKey).not.toBe(first.cacheKey);
    expect(
      noted.contents.endsWith('\nGH_TOKEN covers acme/template-docs-expert only; use the source_control_* tools.'),
    ).toBe(true);

    setSessionEnvironmentNote('sess-1', null);
    const cleared = (await processor.computeStateSignal(stateArgs(requestContext()))) as {
      cacheKey: string;
      contents: string;
    };
    expect(cleared.cacheKey).toBe(first.cacheKey);
    expect(cleared.contents).not.toContain('GH_TOKEN');
    expect('note' in environment).toBe(false);
  });

  it('keeps the build note across a new boot record, renders it before the boot note, and drops it when cleared', async () => {
    recordSessionEnvironment('sess-1', environment);
    const processor = new FactoryEnvironmentStateProcessor();
    const first = (await processor.computeStateSignal(stateArgs(requestContext()))) as { cacheKey: string };

    setSessionEnvironmentBuildNote('sess-1', 'This sandbox runs the previous build.');
    // A boot records the environment afresh; the build note is not part of it.
    recordSessionEnvironment('sess-1', { ...environment, note: 'Boot note.' });
    const noted = (await processor.computeStateSignal(stateArgs(requestContext()))) as {
      cacheKey: string;
      contents: string;
    };
    expect(noted.contents.endsWith('\nThis sandbox runs the previous build.\nBoot note.')).toBe(true);

    recordSessionEnvironment('sess-1', environment);
    setSessionEnvironmentBuildNote('sess-1', null);
    const cleared = (await processor.computeStateSignal(stateArgs(requestContext()))) as {
      cacheKey: string;
      contents: string;
    };
    expect(cleared.cacheKey).toBe(first.cacheKey);
    expect(cleared.contents).not.toContain('previous build');
  });

  it('tells a session about its replaced sandbox with or without an environment, until the note is cleared', async () => {
    const processor = new FactoryEnvironmentStateProcessor();
    const note = 'Your sandbox now runs on a new VM.';
    setSessionSandboxNote('sess-1', note);

    const alone = (await processor.computeStateSignal(stateArgs(requestContext()))) as {
      cacheKey: string;
      contents: string;
    };
    expect(alone).toMatchObject({ id: 'factory-environment', mode: 'snapshot', contents: note });
    const inWindow = {
      contextWindow: { hasSnapshot: true },
      lastSnapshot: { metadata: { state: { cacheKey: alone.cacheKey } } },
      tracking: { currentCacheKey: alone.cacheKey },
    };
    await expect(processor.computeStateSignal(stateArgs(requestContext(), inWindow))).resolves.toBeUndefined();

    recordSessionEnvironment('sess-1', { ...environment, note: 'Boot note.' });
    const withEnvironment = (await processor.computeStateSignal(stateArgs(requestContext()))) as {
      cacheKey: string;
      contents: string;
    };
    expect(withEnvironment.contents.endsWith(`\n${note}\nBoot note.`)).toBe(true);

    setSessionSandboxNote('sess-1', null);
    const cleared = (await processor.computeStateSignal(stateArgs(requestContext()))) as {
      cacheKey: string;
      contents: string;
    };
    expect(cleared.cacheKey).not.toBe(withEnvironment.cacheKey);
    expect(cleared.contents).not.toContain('new VM');

    // A note not sent yet survives an idle unload, which clears the state,
    // and a start that is not a replacement; a retirement drops it.
    setSessionSandboxNote('sess-1', note);
    clearSessionEnvironment('sess-1');
    setSessionSandboxNote('sess-1', null);
    await expect(processor.computeStateSignal(stateArgs(requestContext()))).resolves.toMatchObject({
      contents: note,
    });
    setSessionSandboxNote('sess-1', note);
    clearSessionSandboxNote('sess-1');
    await expect(processor.computeStateSignal(stateArgs(requestContext()))).resolves.toBeUndefined();
  });

  it('withdraws a note-only snapshot once the note clears, so a later replacement is announced again', async () => {
    const processor = new FactoryEnvironmentStateProcessor();
    const note = 'Your sandbox now runs on a new VM.';
    const signal = (cacheKey?: string) =>
      processor.computeStateSignal(
        stateArgs(
          requestContext(),
          cacheKey
            ? {
                contextWindow: { hasSnapshot: true },
                lastSnapshot: { metadata: { state: { cacheKey } } },
                tracking: { currentCacheKey: cacheKey },
              }
            : {},
        ),
      ) as Promise<{ cacheKey: string; contents: string } | undefined>;
    // A session that never had a note gets nothing, whatever the window holds.
    await expect(signal()).resolves.toBeUndefined();
    await expect(signal('environment:0123456789abcdef')).resolves.toBeUndefined();

    setSessionSandboxNote('sess-1', note);
    const noted = (await signal())!;
    setSessionSandboxNote('sess-1', null);
    const neutral = (await signal(noted.cacheKey))!;
    expect(neutral.cacheKey).not.toBe(noted.cacheKey);
    expect(neutral.contents).not.toContain('new VM');
    await expect(signal(neutral.cacheKey)).resolves.toBeUndefined();

    setSessionSandboxNote('sess-1', note);
    expect((await signal(neutral.cacheKey))?.contents).toBe(note);
  });

  it.each([false, true])(
    'sends a second replacement with the same text while the first is still in the window (environment: %s)',
    async withEnvironment => {
      if (withEnvironment) recordSessionEnvironment('sess-1', environment);
      const processor = new FactoryEnvironmentStateProcessor();
      const note = 'Your sandbox now runs on a different VM.';
      const signal = (cacheKey?: string) =>
        processor.computeStateSignal(
          stateArgs(
            requestContext(),
            cacheKey
              ? {
                  contextWindow: { hasSnapshot: true },
                  lastSnapshot: { metadata: { state: { cacheKey } } },
                  tracking: { currentCacheKey: cacheKey },
                }
              : {},
          ),
        ) as Promise<{ cacheKey: string; contents: string } | undefined>;

      setSessionSandboxNote('sess-1', note, 'vm-b');
      const first = (await signal())!;
      // The same replacement is not sent twice.
      await expect(signal(first.cacheKey)).resolves.toBeUndefined();

      setSessionSandboxNote('sess-1', note, 'vm-c');
      const second = await signal(first.cacheKey);
      expect(second?.contents).toContain(note);
      expect(second?.contents).not.toContain('vm-c');
    },
  );

  it('never renders a token or a clone URL: the state only carries slugs, paths, branches and statuses', async () => {
    recordSessionEnvironment('sess-1', environment);
    const processor = new FactoryEnvironmentStateProcessor();
    const signal = await processor.computeStateSignal(stateArgs(requestContext()));
    const rendered = JSON.stringify(signal);
    expect(rendered).not.toMatch(/https?:\/\/|token|authorization/i);
  });

  it('keeps teardown commands beside the state and drops them with it', () => {
    recordSessionEnvironment('sess-1', environment, [
      { slug: 'acme/mastra', dir: '/home/user/mastra', command: 'pnpm stop' },
    ]);
    expect(peekSessionEnvironmentTeardown('sess-1')).toEqual([
      { slug: 'acme/mastra', dir: '/home/user/mastra', command: 'pnpm stop' },
    ]);
    clearSessionEnvironment('sess-1');
    expect(peekSessionEnvironmentTeardown('sess-1')).toEqual([]);
  });
});
