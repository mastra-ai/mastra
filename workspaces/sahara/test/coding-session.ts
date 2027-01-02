// One session of the coding agent in examples/coding-agent.ts: the sandbox of
// a project, found again by the project's name, the agent that works in it,
// and what a session does at its end. The command line in coding-agent.ts
// runs it with a real model; tests/agent/coding-agent.test.ts runs it with a
// scripted one against a real install.
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';

import { SaharaSandbox } from '../src/index';
import type { SaharaSandboxOptions } from '../src/index';

/** What a session is given. */
export interface CodingSession {
  /** The project's name: the sandbox's logical id and its checkpoint's name. */
  project: string;
  /** What the user asks for. */
  task: string;
  /** The model, as Mastra's Agent takes one. */
  model: ConstructorParameters<typeof Agent>[0]['model'];
  /** A project whose newest checkpoint a new project goes on from. */
  fork?: string;
  /** More options for the sandbox, such as the install to use or labels. */
  sandbox?: SaharaSandboxOptions;
}

/** What a session came to. */
export interface CodingSessionResult {
  /** The agent's last words. */
  text: string;
  /** The processes still running at the session's end. */
  running: { pid: string; command: string | undefined }[];
  /** The Sahara sandbox the session worked in. */
  sandboxId: string | undefined;
}

/**
 * Run one session: the agent works the task, the processes still running are
 * listed, a checkpoint keeps what the session left, processes and all, and
 * the sandbox is paused until the next session.
 */
export async function codingSession(session: CodingSession): Promise<CodingSessionResult> {
  const sandbox = new SaharaSandbox({
    id: session.project,
    workingDirectory: '/root/project',
    // The install pauses the sandbox once it has been idle this long, if this
    // program ends without stop(). Design, ends: a session's pause between turns.
    pauseAfterMs: 15 * 60_000,
    ...session.sandbox,
    ...(session.fork !== undefined && { seedCheckpointName: session.fork }),
  });
  const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
  const agent = new Agent({
    id: 'coding-agent',
    name: 'Coding agent',
    instructions:
      'You write and run code in the workspace. Start servers as background processes, and give the user the address that getPortUrl gives for each port they should open.',
    model: session.model,
    workspace,
  });
  let result: CodingSessionResult;
  try {
    // Design, ends: enough steps for a task of a few files and a server.
    const answer = await agent.generate(session.task, { maxSteps: 30 });
    const running = (await sandbox.processes.list())
      .filter(process => process.running)
      .map(process => ({ pid: process.pid, command: process.command }));
    // What the session left, processes and all, for a project that is closed later or forked.
    await sandbox.snapshot();
    result = { text: answer.text, running, sandboxId: sandbox.sandboxId };
  } catch (error) {
    // Both failures are kept: the session's, and the pause's if it fails too.
    try {
      await sandbox._stop();
    } catch (stopError) {
      throw new AggregateError([error, stopError], 'the session failed, and so did its pause');
    }
    throw error;
  }
  // Pauses the sandbox: the processes are kept and go on at the next session.
  // Mastra's callers use the `_`-prefixed lifecycle calls, which keep the
  // sandbox's status.
  await sandbox._stop();
  return result;
}
