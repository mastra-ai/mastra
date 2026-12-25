// On a real install: a port's public web address, under the install's own
// domain, reaches a server in the sandbox.
import assert from 'node:assert/strict';

import { afterAll, test } from 'vitest';

import { TEST_MS, sandbox, sh, skip, sweepOwnRun, webDomain } from '../../test/install';

afterAll(sweepOwnRun);

test(
  "getPortUrl() gives an address under the install's web domain that reaches the server, or null with no domain",
  { skip, timeout: TEST_MS },
  async () => {
    const box = sandbox('ports');
    try {
      await box._start();
      await sh(box, 'mkdir -p /srv && echo served > /srv/index.html');
      const server = await box.processes.spawn('python3 -m http.server 8080 --directory /srv');
      await sh(box, 'until curl -fsS http://127.0.0.1:8080/ >/dev/null; do sleep 0.2; done');

      const url = await box.networking.getPortUrl(8080);

      if (webDomain === undefined) {
        assert.equal(url, null);
        return;
      }
      assert.ok(url !== null);
      const address = new URL(url);
      assert.equal(address.protocol, 'https:');
      assert.ok(address.hostname.endsWith(`.${webDomain}`), `${address.hostname} is not under ${webDomain}`);
      // A new name can take a while to be seen; the test's own timeout bounds it.
      for (;;) {
        const answer = await fetch(url).catch(() => undefined);
        if (answer?.ok === true) {
          assert.equal((await answer.text()).trim(), 'served');
          break;
        }
        // Placeholder, paces: how often the address is tried.
        await new Promise(resolve => setTimeout(resolve, 1_000));
      }
      await server.kill();
    } finally {
      await box._destroy();
    }
  },
);
