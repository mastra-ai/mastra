// On a real install: a Mastra agent, driven by a scripted model, works in a
// Sahara sandbox through its tool calls alone (examples/agent-loop.ts). Every
// answer a tool gave is checked, and what the answers claim is checked again
// on the install itself.
import assert from 'node:assert/strict';

import { afterAll, test } from 'vitest';

import { DONE, PORT, agentLoop, agentLoopScript, jsonOf, pidOf, served, textOf } from '../../test/agent-loop';
import { RUN_LABEL, TEST_MS, client, run, sandbox, skip, sweepOwnRun, webDomain } from '../../test/install';
import { ScriptedModel } from '../../test/scripted-model';
import { SANDBOX_LABEL } from '../index';
import type { SaharaSandbox } from '../index';

afterAll(sweepOwnRun);

/** Destroy every sandbox, whatever happens to the others; the run sweep is the fallback. */
async function destroyAll(made: SaharaSandbox[]): Promise<unknown[]> {
  const outcomes = await Promise.allSettled(made.map(box => box._destroy()));
  return outcomes.flatMap(outcome => (outcome.status === 'rejected' ? [outcome.reason] : []));
}

test(
  'a Mastra agent makes a sandbox, works its files, serves a port, pauses and resumes it, and forks a checkpoint, all by tool calls',
  { skip, timeout: TEST_MS },
  async () => {
    const box = sandbox('agent');
    const forkId = `${run}-agent-fork`;
    const model = new ScriptedModel(agentLoopScript(forkId), DONE);
    const { agent, forks } = agentLoop(box, model);
    try {
      const result = await agent.generate('Run the session.', { maxSteps: 40 });
      // Each step, how long it took, and the start of what it answered.
      for (const [step, answer] of model.answers) {
        console.log(
          `${step} ${model.took.get(step) ?? -1} ms: ${textOf(answer).replaceAll('\n', ' | ').slice(0, 200)}`,
        );
      }

      assert.equal(model.failed, undefined, `a tool failed: ${JSON.stringify(model.failed)}`);
      assert.equal(result.text, DONE);
      const answer = (step: string): string => textOf(model.answers.get(step));
      const object = (step: string): Record<string, unknown> => jsonOf(model.answers.get(step));

      // The first command made the sandbox, labelled for its logical id.
      assert.match(answer('first'), /Linux/);
      const sandboxId = box.sandboxId;
      assert.ok(sandboxId !== undefined);
      const made = await client().sandbox(sandboxId);
      assert.equal(made.labels[RUN_LABEL], run);
      assert.ok(made.labels[SANDBOX_LABEL] !== undefined);

      // Files: written, read, edited, listed, looked at and deleted.
      assert.match(answer('readNotes'), /first line/);
      assert.match(answer('catNotes'), /edited line/);
      assert.doesNotMatch(answer('catNotes'), /first line/);
      assert.match(answer('listBefore'), /notes\.txt/);
      assert.match(answer('listBefore'), /server\.py/);
      assert.match(answer('statServer'), /server\.py/);
      assert.match(answer('statServer'), /Type: file/);
      assert.match(answer('listAfter'), /server\.py/);
      assert.doesNotMatch(answer('listAfter'), /notes\.txt/);

      // A server in the background, reached from inside and from the internet.
      const pid = pidOf(answer('serve'));
      const inside = served(answer('inside'));
      assert.equal(inside.hits, 1);
      let hits = inside.hits;
      const outside = object('outside');
      if (webDomain === undefined) {
        assert.equal(outside['url'], null);
      } else {
        const url = new URL(String(outside['url']));
        assert.equal(url.protocol, 'https:');
        assert.ok(url.hostname.endsWith(`.${webDomain}`), `${url.hostname} is not under ${webDomain}`);
        assert.equal(outside['status'], 200);
        hits += 1;
        assert.deepEqual(served(String(outside['body'])), { pid: inside.pid, hits });
      }

      // Paused with the server in it, and resumed as the same boot with the same
      // server, which counts on from where it was.
      const paused = object('pause');
      assert.equal(paused['sandboxId'], sandboxId);
      assert.equal(paused['phase'], 'paused');
      assert.equal(paused['status'], 'stopped');
      const resumed = object('resume');
      assert.equal(resumed['outcome'], 'connected');
      assert.equal(resumed['sandboxId'], sandboxId);
      assert.equal(resumed['phase'], 'ready');
      assert.equal(resumed['boot'], paused['boot']);
      assert.match(answer('serverOutput'), new RegExp(`listening on ${PORT}`));
      assert.doesNotMatch(answer('serverOutput'), /Exit code/);
      const afterPause = object('outsideAfterPause');
      if (webDomain === undefined) {
        assert.equal(afterPause['url'], null);
      } else {
        hits += 1;
        assert.deepEqual(served(String(afterPause['body'])), { pid: inside.pid, hits });
      }

      // A checkpoint with the processes, and a fork that goes on from it with
      // the same server, counting on from the checkpoint, beside the source.
      const checkpoint = object('checkpoint');
      assert.equal(checkpoint['state'], 'ready');
      assert.equal(checkpoint['memory'], true);
      const fork = object('fork');
      assert.equal(fork['outcome'], 'created');
      assert.notEqual(fork['sandboxId'], sandboxId);
      assert.equal(fork['restoredFrom'], checkpoint['snapshotId']);
      assert.equal(fork['exitCode'], 0);
      assert.deepEqual(served(String(fork['stdout'])), { pid: inside.pid, hits: hits + 1 });
      assert.match(String(fork['stdout']), /files-kept/);
      assert.deepEqual(served(answer('sourceAfterFork')), { pid: inside.pid, hits: hits + 1 });
      assert.match(answer('kill'), new RegExp(`Process ${pid} has been killed`));

      // What the answers claim, read from the install.
      const snapshot = await client().snapshot(String(checkpoint['snapshotId']));
      assert.equal(snapshot.state, 'ready');
      assert.equal(snapshot.memory, true);
      assert.equal(snapshot.labels?.[RUN_LABEL], run);
      const forked = await client().sandbox(String(fork['sandboxId']));
      assert.equal(forked.phase, 'ready');
      assert.equal(forked.labels[RUN_LABEL], run);
      assert.equal((await client().sandbox(sandboxId)).boot, paused['boot']);
    } catch (error) {
      // A failed teardown is reported with the test's own failure, not instead of it.
      const teardown = await destroyAll([...forks, box]);
      throw teardown.length > 0
        ? new AggregateError([error, ...teardown], 'the test failed, and so did its teardown')
        : error;
    }
    const teardown = await destroyAll([...forks, box]);
    if (teardown.length > 0) {
      throw new AggregateError(teardown, `${teardown.length} sandbox(es) were not destroyed`);
    }
  },
);
