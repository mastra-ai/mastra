// A Mastra agent that works in a Sahara sandbox, and the script that drives
// it with no model behind it.
//
// The agent's workspace is a SaharaSandbox with its native filesystem, so it
// has Mastra's own tools for commands, background processes and files. Five
// tools of the app's own reach what Mastra's tools do not: a port's public
// web address, fetched from outside the sandbox, pausing and resuming the
// sandbox, a checkpoint, and a fork of it.
//
// `agentLoopScript()` is a whole session as tool calls: it makes the sandbox,
// writes, reads, edits, lists and deletes files, starts a web server in the
// background and fetches it through its public address, pauses the sandbox
// and resumes it with the server still running and still counting, takes a
// checkpoint, and forks it with the server going on in the fork. The test
// graph's node `mastraAgent` plays it against a real install
// (tests/agent/agent-loop.test.ts).
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { WORKSPACE_TOOLS, Workspace } from '@mastra/core/workspace';
import { z } from 'zod';

import type { SaharaSandbox } from '../src/index';
import type { Step } from './scripted-model';
import { jsonOf, textOf } from './scripted-model';

/** The names of the app's own tools. */
export const TOOLS = {
  openPort: 'sahara_open_port',
  pause: 'sahara_pause',
  resume: 'sahara_resume',
  checkpoint: 'sahara_checkpoint',
  fork: 'sahara_fork',
} as const;

/** The port the script's server listens on. */
export const PORT = 3000;

// A server that counts the requests it has served, in its memory: a server
// that started again would count from 1 again, and have another pid. It is
// Python, which every Sahara image has.
const SERVER = `import http.server, json, os, threading
hits = 0
lock = threading.Lock()
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        global hits
        with lock:
            hits += 1
            body = json.dumps({"pid": os.getpid(), "hits": hits}, separators=(",", ":")).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        print("hit", hits, flush=True)
    def log_message(self, *args):
        pass
server = http.server.ThreadingHTTPServer(("", ${PORT}), Handler)
print("listening on ${PORT}", flush=True)
server.serve_forever()
`;

/** What the app is made of: the agent, its workspace, and the forks its fork tool made. */
export interface AgentLoop {
  agent: Agent;
  workspace: Workspace;
  forks: SaharaSandbox[];
}

/** The agent of `sandbox`, driven by `model`. */
export function agentLoop(sandbox: SaharaSandbox, model: ConstructorParameters<typeof Agent>[0]['model']): AgentLoop {
  const forks: SaharaSandbox[] = [];
  const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });

  const openPort = createTool({
    id: TOOLS.openPort,
    description: 'Open a port of the sandbox at a public web address, and fetch the address from outside the sandbox.',
    inputSchema: z.object({ port: z.number().int().min(1).max(65_535) }),
    execute: async ({ port }) => {
      const url = await sandbox.networking.getPortUrl(port);
      if (url === null) {
        return { url: null, status: 0, body: '' };
      }
      const served = await fetchServed(url);
      return { url, status: served.status, body: served.body };
    },
  });

  const pause = createTool({
    id: TOOLS.pause,
    description:
      'Pause the sandbox: its memory, disk and processes are kept, the processes paused, and it uses no machine.',
    inputSchema: z.object({}),
    execute: async () => {
      await sandbox._stop();
      const sandboxId = sandbox.sandboxId;
      if (sandboxId === undefined) {
        throw new Error('the sandbox has no Sahara sandbox to pause');
      }
      const phase = await untilPaused(sandbox, sandboxId);
      const { boot } = await sandbox.client.sandbox(sandboxId);
      return { sandboxId, status: sandbox.status, phase, boot };
    },
  });

  const resume = createTool({
    id: TOOLS.resume,
    description: 'Resume the paused sandbox where it was.',
    inputSchema: z.object({}),
    execute: async () => {
      const started = await sandbox._start();
      const sandboxId = sandbox.sandboxId ?? '';
      const now = await sandbox.client.sandbox(sandboxId);
      return {
        outcome: started?.outcome ?? 'unknown',
        sandboxId,
        status: sandbox.status,
        phase: now.phase,
        boot: now.boot,
      };
    },
  });

  const checkpoint = createTool({
    id: TOOLS.checkpoint,
    description: "Keep the sandbox's disk and running processes as its checkpoint. The sandbox runs on.",
    inputSchema: z.object({}),
    execute: async () => {
      const snapshot = await sandbox.takeCheckpoint();
      return {
        snapshotId: snapshot.id,
        state: snapshot.state,
        memory: snapshot.memory === true,
        name: sandbox.checkpointName,
      };
    },
  });

  const fork = createTool({
    id: TOOLS.fork,
    description:
      "Start a new sandbox that goes on from this one's checkpoint, processes and all, and run a command in it.",
    inputSchema: z.object({ id: z.string(), command: z.string() }),
    execute: async ({ id, command }) => {
      const made = sandbox.clone({ id, seedCheckpointName: sandbox.checkpointName });
      forks.push(made);
      const started = await made._start();
      const result = await made.executeCommand!('sh', ['-c', command]);
      const info = await made.getInfo();
      return {
        outcome: started?.outcome ?? 'unknown',
        sandboxId: made.sandboxId ?? '',
        restoredFrom: String(info.metadata?.['restoredFrom'] ?? ''),
        exitCode: result.exitCode,
        stdout: result.stdout,
      };
    },
  });

  const agent = new Agent({
    id: 'sahara-agent-loop',
    name: 'Sahara agent loop',
    instructions:
      'You work in a Sahara sandbox. Use the workspace tools for files and commands, start servers in the background, and use the sahara_ tools to publish a port, pause and resume the sandbox, keep a checkpoint and fork it.',
    model,
    workspace,
    tools: {
      [TOOLS.openPort]: openPort,
      [TOOLS.pause]: pause,
      [TOOLS.resume]: resume,
      [TOOLS.checkpoint]: checkpoint,
      [TOOLS.fork]: fork,
    },
  });
  return { agent, workspace, forks };
}

/**
 * Fetch `url` until it serves, for at most `withinMs`: a new web address
 * answers once the install's gateway routes it.
 */
async function fetchServed(url: string, withinMs = 120_000): Promise<{ status: number; body: string }> {
  const deadline = Date.now() + withinMs;
  let last: unknown;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(
        `${url} did not serve within ${withinMs} ms: ${last instanceof Error ? last.message : String(last)}`,
      );
    }
    try {
      // The request and its body share the time that is left.
      const answer = await fetch(url, { signal: AbortSignal.timeout(left) });
      const body = await answer.text();
      if (answer.ok) {
        return { status: answer.status, body };
      }
      last = `${answer.status}: ${body.slice(0, 200)}`;
    } catch (error) {
      // Not served yet: asked again below.
      last = error;
    }
    // Placeholder, paces: how often the address is tried.
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
}

/** Read the sandbox's phase until it is paused (or closed), for at most `withinMs`, and say which. */
async function untilPaused(sandbox: SaharaSandbox, sandboxId: string, withinMs = 120_000): Promise<string> {
  const deadline = Date.now() + withinMs;
  for (;;) {
    const now = await sandbox.client.sandbox(sandboxId);
    if (now.phase === 'paused' || now.phase === 'closed') {
      return now.phase;
    }
    if (Date.now() >= deadline) {
      throw new Error(`${sandboxId} did not pause within ${withinMs} ms: it is ${now.phase}`);
    }
    // Placeholder, paces: how often the phase is read.
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

const SANDBOX = WORKSPACE_TOOLS.SANDBOX;
const FILES = WORKSPACE_TOOLS.FILESYSTEM;

/** The PID that a background start answered with. */
export function pidOf(answer: string): string {
  const pid = /PID: ([^)\s]+)/.exec(answer)?.[1];
  if (pid === undefined) {
    throw new Error(`no PID in ${JSON.stringify(answer)}`);
  }
  return pid;
}

/** A whole session as tool calls. `forkId` is the logical id of the fork it makes. */
export function agentLoopScript(forkId: string): Step[] {
  // At most 60 s of tries, 2 s each; a server that never binds fails the line.
  const curl = `ok=; for i in $(seq 1 300); do curl -fsS -m 2 http://127.0.0.1:${PORT}/ && ok=1 && break; sleep 0.2; done; test -n "$ok"`;
  return [
    {
      name: 'first',
      tool: SANDBOX.EXECUTE_COMMAND,
      input: () => ({ command: 'mkdir -p /root/app && uname -s && cat /proc/sys/kernel/random/boot_id' }),
    },
    { name: 'writeServer', tool: FILES.WRITE_FILE, input: () => ({ path: '/root/app/server.py', content: SERVER }) },
    {
      name: 'writeNotes',
      tool: FILES.WRITE_FILE,
      input: () => ({ path: '/root/app/notes.txt', content: 'first line\nsecond line\n' }),
    },
    { name: 'readNotes', tool: FILES.READ_FILE, input: () => ({ path: '/root/app/notes.txt' }) },
    {
      name: 'editNotes',
      tool: FILES.EDIT_FILE,
      input: () => ({ path: '/root/app/notes.txt', old_string: 'first line', new_string: 'edited line' }),
    },
    { name: 'catNotes', tool: SANDBOX.EXECUTE_COMMAND, input: () => ({ command: 'cat /root/app/notes.txt' }) },
    { name: 'listBefore', tool: FILES.LIST_FILES, input: () => ({ path: '/root/app' }) },
    { name: 'statServer', tool: FILES.FILE_STAT, input: () => ({ path: '/root/app/server.py' }) },
    { name: 'deleteNotes', tool: FILES.DELETE, input: () => ({ path: '/root/app/notes.txt' }) },
    { name: 'listAfter', tool: FILES.LIST_FILES, input: () => ({ path: '/root/app' }) },
    {
      name: 'serve',
      tool: SANDBOX.EXECUTE_COMMAND,
      input: () => ({ command: 'python3 /root/app/server.py', background: true }),
    },
    { name: 'inside', tool: SANDBOX.EXECUTE_COMMAND, input: () => ({ command: curl }) },
    { name: 'outside', tool: TOOLS.openPort, input: () => ({ port: PORT }) },
    { name: 'pause', tool: TOOLS.pause, input: () => ({}) },
    { name: 'resume', tool: TOOLS.resume, input: () => ({}) },
    {
      name: 'serverOutput',
      tool: SANDBOX.GET_PROCESS_OUTPUT,
      input: answers => ({ pid: pidOf(textOf(answers.get('serve'))) }),
    },
    { name: 'outsideAfterPause', tool: TOOLS.openPort, input: () => ({ port: PORT }) },
    { name: 'checkpoint', tool: TOOLS.checkpoint, input: () => ({}) },
    {
      name: 'fork',
      tool: TOOLS.fork,
      input: () => ({ id: forkId, command: `${curl} && echo && test -f /root/app/server.py && echo files-kept` }),
    },
    { name: 'sourceAfterFork', tool: SANDBOX.EXECUTE_COMMAND, input: () => ({ command: curl }) },
    { name: 'kill', tool: SANDBOX.KILL_PROCESS, input: answers => ({ pid: pidOf(textOf(answers.get('serve'))) }) },
  ];
}

/** What the script's last answer says once every step has run. */
export const DONE =
  'The session ran: files, a server at its public address, a pause and a resume, a checkpoint and a fork.';

/** The server's own words, from an answer that holds its JSON. */
export function served(text: string): { pid: number; hits: number } {
  const found = /\{"pid":(\d+),"hits":(\d+)\}/.exec(text);
  if (found === null) {
    throw new Error(`no answer of the server in ${JSON.stringify(text)}`);
  }
  return { pid: Number(found[1]), hits: Number(found[2]) };
}

export { jsonOf, textOf };
