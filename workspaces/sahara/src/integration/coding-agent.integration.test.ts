// On a real install: the coding agent of examples/coding-agent.ts, driven by
// a scripted model, over three sessions. The first writes a server and starts
// it in the background, and the session pauses the sandbox with a checkpoint.
// The second resumes the same sandbox, with the same server still counting.
// The third is a fork of the project, which goes on from its checkpoint with
// the server running.
import assert from 'node:assert/strict';

import { WORKSPACE_TOOLS } from '@mastra/core/workspace';
import { afterAll, test } from 'vitest';

import { codingSession } from '../../test/coding-session';
import { RUN_LABEL, TEST_MS, client, run, skip, sweepOwnRun, untilPhase } from '../../test/install';
import { ScriptedModel, textOf } from '../../test/scripted-model';
import type { Step } from '../../test/scripted-model';

afterAll(sweepOwnRun);

const PORT = 3000;
// A server that counts its requests in memory: one started again would count from 1, with another pid.
const SERVER = `import http.server, json, os
hits = 0
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        global hits
        hits += 1
        body = json.dumps({"pid": os.getpid(), "hits": hits}, separators=(",", ":")).encode()
        self.send_response(200)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
http.server.HTTPServer(("", ${PORT}), Handler).serve_forever()
`;
// At most 60 s of tries, 2 s each; a server that never binds fails the command.
const CURL = `ok=; for i in $(seq 1 300); do curl -fsS -m 2 http://127.0.0.1:${PORT}/ && ok=1 && break; sleep 0.2; done; test -n "$ok"`;
const SANDBOX = WORKSPACE_TOOLS.SANDBOX;
const FILES = WORKSPACE_TOOLS.FILESYSTEM;
const DONE = 'Done.';

function served(text: string): { pid: number; hits: number } {
  const found = /\{"pid":(\d+),"hits":(\d+)\}/.exec(text);
  if (found === null) {
    throw new Error(`no answer of the server in ${JSON.stringify(text)}`);
  }
  return { pid: Number(found[1]), hits: Number(found[2]) };
}

async function session(
  project: string,
  steps: Step[],
  fork?: string,
): Promise<{ model: ScriptedModel; sandboxId: string | undefined; running: number }> {
  const model = new ScriptedModel(steps, DONE);
  const result = await codingSession({
    project,
    task: 'Write a web server on port 3000 and start it.',
    model,
    ...(fork !== undefined && { fork }),
    sandbox: { labels: { [RUN_LABEL]: run } },
  });
  assert.equal(model.failed, undefined, `a tool failed: ${JSON.stringify(model.failed)}`);
  assert.equal(result.text, DONE);
  return { model, sandboxId: result.sandboxId, running: result.running.length };
}

test(
  'the coding agent writes and starts a server, the next session resumes it still serving, and a fork goes on from the checkpoint',
  { skip, timeout: TEST_MS },
  async () => {
    const project = `${run}-coding`;
    const forked = `${run}-coding-fork`;

    const first = await session(project, [
      { name: 'write', tool: FILES.WRITE_FILE, input: () => ({ path: '/root/project/server.py', content: SERVER }) },
      {
        name: 'serve',
        tool: SANDBOX.EXECUTE_COMMAND,
        input: () => ({ command: 'python3 /root/project/server.py', background: true }),
      },
      { name: 'check', tool: SANDBOX.EXECUTE_COMMAND, input: () => ({ command: CURL }) },
    ]);
    const before = served(textOf(first.model.answers.get('check')));
    assert.equal(before.hits, 1);
    assert.equal(first.running, 1);
    assert.ok(first.sandboxId !== undefined);
    // The session paused the sandbox, and its checkpoint holds the memory.
    // The pause is recorded at once and done once the host has stored the sandbox.
    await untilPhase(first.sandboxId, 'paused');
    const checkpoints = [];
    for await (const found of client().snapshots({ labels: { [RUN_LABEL]: run } })) {
      // Other files of the run take snapshots of their own at the same time.
      if (found.sandbox === first.sandboxId) {
        checkpoints.push(found);
      }
    }
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0]?.memory, true);

    const second = await session(project, [
      { name: 'check', tool: SANDBOX.EXECUTE_COMMAND, input: () => ({ command: CURL }) },
    ]);
    assert.equal(second.sandboxId, first.sandboxId);
    assert.deepEqual(served(textOf(second.model.answers.get('check'))), { pid: before.pid, hits: 2 });

    const third = await session(
      forked,
      [
        {
          name: 'check',
          tool: SANDBOX.EXECUTE_COMMAND,
          input: () => ({ command: `${CURL} && echo && test -f /root/project/server.py && echo files-kept` }),
        },
      ],
      project,
    );
    assert.notEqual(third.sandboxId, first.sandboxId);
    const fork = textOf(third.model.answers.get('check'));
    // The fork goes on from the second session's checkpoint: the same server, counting on.
    assert.deepEqual(served(fork), { pid: before.pid, hits: 3 });
    assert.match(fork, /files-kept/);
  },
);
